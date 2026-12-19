from pathlib import Path
import subprocess

import pytest

from alicaplan.check import check_docs
from alicaplan.cli import main
from alicaplan.compiler import CompileError, compile_dir
from alicaplan.expr import ExprError, parse_expression
from alicaplan.jsonio import load_dirs, write_docs


def compile_yaml(tmp_path: Path, text: str):
    src = tmp_path / "src"
    src.mkdir()
    (src / "team.alica.yaml").write_text(text)
    return compile_dir(str(src))


def test_parse_expression_valid():
    parsed = parse_expression(
        "global.ball_x > thresh && !global.ball_in_own_half && hypot(global.ball_x, global.ball_y) < 5 && state_time() >= 0.5",
        local_types={"thresh": "double"},
    )
    assert parsed.local_keys == {"thresh"}
    assert parsed.global_keys == {"ball_x", "ball_y", "ball_in_own_half"}
    assert parsed.root_type == "bool"


@pytest.mark.parametrize(
    "expr",
    [
        "",
        "1 +",
        "1 < 2 < 3",
        "foo.bar == 1",
        "global == 1",
        "local == 1",
        "nope(1)",
        "abs(1, 2)",
        "child_success(42)",
        "has(123)",
        "1 + 'a' == 2",
        "true < false",
        "1 && true",
        "!42",
        "(" * 70 + "true" + ")" * 70,
    ],
)
def test_parse_expression_invalid(expr):
    with pytest.raises(ExprError):
        parse_expression(expr)


def test_compile_and_roundtrip_expression_conditions(tmp_path: Path):
    docs = compile_yaml(
        tmp_path,
        """
task_repository:
  tasks: [Play, Sub]

condition_repository:
  conditions:
    PastThresh:
      blackboard: { thresh: double }
      expr: "global.ball_x > thresh"

plans:
  Attack:
    blackboard: { scored: bool }
    pre: "global.ball_x > 0"
    runtime: { expr: "global.ball_x > -1 && !scored" }
    entryPoints:
      - { task: Sub, state: Go }
    states:
      Go: []
      success: null
    transitions:
      - Go -> success: { expr: "state_time() >= 0.5" }

  Match:
    master: true
    blackboard: { limit: { type: double, default: "2.0" } }
    entryPoints:
      - { task: Play, state: Wait }
    states:
      Wait: []
      Active: [Attack]
    transitions:
      - Wait -> Active:
          condition: PastThresh
          in: { thresh: limit }
      - Active -> Wait:
          expr: "any_child_success() || global.ball_x < -limit"
          in: { limit: limit }

roleset:
  roles:
    Player:
      priorities: { Play: 0.9, Sub: 0.9 }
""",
    )
    findings = [f for f in check_docs(docs) if f.severity == "error"]
    assert findings == []

    # Write compiled JSON, decompile, recompile, and verify byte-identical JSON.
    out1 = tmp_path / "out1"
    write_docs(docs, str(out1))
    assert main(["decompile", str(out1), "-o", str(tmp_path / "src2")]) == 0
    assert main(["compile", str(tmp_path / "src2"), "-o", str(tmp_path / "out2")]) == 0
    out2 = tmp_path / "out2"

    files1 = sorted(p.relative_to(out1) for p in out1.rglob("*") if p.is_file())
    files2 = sorted(p.relative_to(out2) for p in out2.rglob("*") if p.is_file())
    assert files1 == files2
    for rel in files1:
        assert (out1 / rel).read_text() == (out2 / rel).read_text(), rel


def test_check_catches_expression_errors(tmp_path: Path):
    docs = compile_yaml(
        tmp_path,
        """
task_repository:
  tasks: [Play]

condition_repository:
  conditions:
    BadSyntax: { expr: "global.ball_x >" }
    MissingKey: { expr: "unknown_key > 0" }
    NonBool: { expr: "1 + 2" }

plans:
  Sub:
    blackboard: { x: double }
    pre: "x > 0"
    runtime: "missing_local > 0"
    entryPoints:
      - { task: Play, state: A }
    states:
      A: []
      success: null
    transitions:
      - A -> success: BadSyntax
      - A -> success: MissingKey
      - A -> success: NonBool

roleset:
  roles:
    Player:
      priorities: { Play: 1.0 }
""",
    )
    findings = check_docs(docs)
    codes = [(f.code, f.message) for f in findings if f.severity == "error"]
    assert any(c == "expr-syntax" and "BadSyntax" in m for c, m in codes)
    assert any(c == "expr-key" and "unknown_key" in m for c, m in codes)
    assert any(c == "expr-type" and "NonBool" in m for c, m in codes)
    assert any(c == "expr-key" and "preCondition cannot read plan-local key 'x'" in m for c, m in codes)
    assert any(c == "expr-key" and "missing_local" in m for c, m in codes)


def test_compile_rejects_conflicting_condition_and_expr(tmp_path: Path):
    with pytest.raises(CompileError):
        compile_yaml(
            tmp_path,
            """
task_repository:
  tasks: [Play]
condition_repository:
  conditions:
    Both: { expr: "true", conditionString: "true" }
""",
        )


def test_engine_loads_expression_plan(tmp_path: Path, loader):
    src = tmp_path / "src"
    src.mkdir()
    (src / "team.alica.yaml").write_text(
        """
task_repository:
  tasks: [Play]
plans:
  Match:
    master: true
    pre: "global.ball_x >= -100"
    entryPoints:
      - { task: Play, state: A }
    states:
      A: []
      B: []
    transitions:
      - A -> B: { expr: "global.ball_x > 0 && state_time() >= 0.1" }
roleset:
  roles:
    Player:
      priorities: { Play: 1.0 }
"""
    )
    out = tmp_path / "out"
    assert main(["compile", str(src), "-o", str(out)]) == 0
    result = subprocess.run([loader, "Match", "RoleSet", str(out)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
