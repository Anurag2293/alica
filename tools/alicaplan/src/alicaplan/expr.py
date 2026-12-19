from dataclasses import dataclass

MAX_EXPRESSION_LENGTH = 4096
MAX_AST_DEPTH = 64

# Built-in name -> (arity, return_type, arg_types)
# Types: "bool", "num", "str", "any"
BUILTINS = {
    "abs": (1, "num", ("num",)),
    "sqrt": (1, "num", ("num",)),
    "min": (2, "num", ("num", "num")),
    "max": (2, "num", ("num", "num")),
    "hypot": (2, "num", ("num", "num")),
    "clamp": (3, "num", ("num", "num", "num")),
    "any_child_success": (0, "bool", ()),
    "all_child_success": (0, "bool", ()),
    "any_child_failure": (0, "bool", ()),
    "all_child_failure": (0, "bool", ()),
    "child_success": (1, "bool", ("str",)),
    "child_failure": (1, "bool", ("str",)),
    "state_time": (0, "num", ()),
    "plan_time": (0, "num", ()),
    "has": (1, "bool", ("str",)),
    "has_global": (1, "bool", ("str",)),
}

BB_TYPE_TO_EXPR = {
    "bool": "bool",
    "int64": "num",
    "uint64": "num",
    "double": "num",
    "std::string": "str",
    "std::any": "any",
}


class ExprError(ValueError):
    pass


@dataclass
class Token:
    kind: str
    text: str
    pos: int


@dataclass
class ParsedExpr:
    local_keys: set
    global_keys: set
    root_type: str  # "bool", "num", "str", "any"
    uses_has: bool = False


def _is_ident_start(ch):
    return ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ch == "_"


def _is_ident_char(ch):
    return _is_ident_start(ch) or ("0" <= ch <= "9")


def tokenize(src):
    if not isinstance(src, str):
        raise ExprError("condition expression must be a string")
    if len(src) > MAX_EXPRESSION_LENGTH:
        raise ExprError(f"expression exceeds maximum length of {MAX_EXPRESSION_LENGTH} characters")

    tokens = []
    i = 0
    n = len(src)
    two_char = {"&&": "AND", "||": "OR", "==": "EQ", "!=": "NEQ", "<=": "LE", ">=": "GE"}
    one_char = {
        "(": "LPAREN",
        ")": "RPAREN",
        ",": "COMMA",
        "+": "PLUS",
        "-": "MINUS",
        "*": "STAR",
        "/": "SLASH",
        "%": "PERCENT",
        "!": "BANG",
        "<": "LT",
        ">": "GT",
    }

    while i < n:
        c = src[i]
        if c in " \t\n\r":
            i += 1
            continue
        start = i
        if i + 1 < n and src[i : i + 2] in two_char:
            tok = src[i : i + 2]
            tokens.append(Token(two_char[tok], tok, start))
            i += 2
            continue
        if c in one_char:
            tokens.append(Token(one_char[c], c, start))
            i += 1
            continue
        if c == "." and (i + 1 >= n or not ("0" <= src[i + 1] <= "9")):
            tokens.append(Token("DOT", ".", start))
            i += 1
            continue
        if ("0" <= c <= "9") or (c == "." and i + 1 < n and "0" <= src[i + 1] <= "9"):
            while i < n and "0" <= src[i] <= "9":
                i += 1
            if i < n and src[i] == ".":
                i += 1
                while i < n and "0" <= src[i] <= "9":
                    i += 1
            if i < n and src[i] in "eE":
                i += 1
                if i < n and src[i] in "+-":
                    i += 1
                exp_start = i
                while i < n and "0" <= src[i] <= "9":
                    i += 1
                if i == exp_start:
                    raise ExprError(f"malformed exponent at position {start}")
            if i < n and (_is_ident_char(src[i]) or src[i] == "."):
                raise ExprError(f"malformed number at position {start}")
            text = src[start:i]
            if "." in text or "e" in text or "E" in text:
                try:
                    val = float(text)
                except ValueError:
                    raise ExprError(f"invalid floating-point literal '{text}' at position {start}")
                if val != val or val in (float("inf"), float("-inf")):
                    raise ExprError(f"invalid floating-point literal '{text}' at position {start}")
            tokens.append(Token("NUMBER", text, start))
            continue
        if c in ('"', "'"):
            quote = c
            i += 1
            chars = []
            closed = False
            escapes = {"\\": "\\", '"': '"', "'": "'", "n": "\n", "t": "\t", "r": "\r"}
            while i < n:
                if src[i] == quote:
                    i += 1
                    closed = True
                    break
                if src[i] == "\\":
                    i += 1
                    if i >= n:
                        raise ExprError(f"unterminated escape sequence at position {start}")
                    if src[i] not in escapes:
                        raise ExprError(f"unknown escape '\\{src[i]}' at position {i - 1}")
                    chars.append(escapes[src[i]])
                    i += 1
                else:
                    chars.append(src[i])
                    i += 1
            if not closed:
                raise ExprError(f"unterminated string literal at position {start}")
            tokens.append(Token("STRING", "".join(chars), start))
            continue
        if _is_ident_start(c):
            while i < n and _is_ident_char(src[i]):
                i += 1
            ident = src[start:i]
            if ident == "true":
                tokens.append(Token("TRUE", ident, start))
            elif ident == "false":
                tokens.append(Token("FALSE", ident, start))
            else:
                tokens.append(Token("IDENT", ident, start))
            continue
        raise ExprError(f"unexpected character '{c}' at position {start}")

    tokens.append(Token("END", "", n))
    return tokens


class _Parser:
    def __init__(self, tokens, local_types):
        self.tokens = tokens
        self.pos = 0
        self.local_types = local_types
        self.local_keys = set()
        self.global_keys = set()
        self.uses_has = False

    def peek(self):
        return self.tokens[self.pos]

    def advance(self):
        tok = self.tokens[self.pos]
        self.pos += 1
        return tok

    def check_depth(self, depth, pos):
        if depth > MAX_AST_DEPTH:
            raise ExprError(f"expression nesting exceeds maximum depth of {MAX_AST_DEPTH} at position {pos}")

    def parse(self):
        if self.peek().kind == "END":
            raise ExprError("empty condition expression")
        root_type = self.parse_or(0)
        if self.peek().kind != "END":
            raise ExprError(f"unexpected token '{self.peek().text}' at position {self.peek().pos}")
        return ParsedExpr(self.local_keys, self.global_keys, root_type, self.uses_has)

    def _expect_type(self, actual, expected, what, pos):
        if actual != "any" and actual != expected:
            raise ExprError(f"{what} expects {expected}, got {actual} at position {pos}")

    def parse_or(self, depth):
        self.check_depth(depth, self.peek().pos)
        lhs = self.parse_and(depth + 1)
        while self.peek().kind == "OR":
            op = self.advance()
            rhs = self.parse_and(depth + 1)
            self._expect_type(lhs, "bool", "operator '||'", op.pos)
            self._expect_type(rhs, "bool", "operator '||'", op.pos)
            lhs = "bool"
        return lhs

    def parse_and(self, depth):
        self.check_depth(depth, self.peek().pos)
        lhs = self.parse_cmp(depth + 1)
        while self.peek().kind == "AND":
            op = self.advance()
            rhs = self.parse_cmp(depth + 1)
            self._expect_type(lhs, "bool", "operator '&&'", op.pos)
            self._expect_type(rhs, "bool", "operator '&&'", op.pos)
            lhs = "bool"
        return lhs

    def parse_cmp(self, depth):
        self.check_depth(depth, self.peek().pos)
        lhs = self.parse_add(depth + 1)
        if self.peek().kind in ("EQ", "NEQ", "LT", "LE", "GT", "GE"):
            op = self.advance()
            rhs = self.parse_add(depth + 1)
            if op.kind in ("LT", "LE", "GT", "GE"):
                if lhs == "bool" or rhs == "bool":
                    raise ExprError(f"operator '{op.text}' cannot compare bool values at position {op.pos}")
            if lhs != "any" and rhs != "any" and lhs != rhs:
                raise ExprError(f"operator '{op.text}' cannot compare {lhs} and {rhs} at position {op.pos}")
            return "bool"
        return lhs

    def parse_add(self, depth):
        self.check_depth(depth, self.peek().pos)
        lhs = self.parse_mul(depth + 1)
        while self.peek().kind in ("PLUS", "MINUS"):
            op = self.advance()
            rhs = self.parse_mul(depth + 1)
            self._expect_type(lhs, "num", f"operator '{op.text}'", op.pos)
            self._expect_type(rhs, "num", f"operator '{op.text}'", op.pos)
            lhs = "num"
        return lhs

    def parse_mul(self, depth):
        self.check_depth(depth, self.peek().pos)
        lhs = self.parse_unary(depth + 1)
        while self.peek().kind in ("STAR", "SLASH", "PERCENT"):
            op = self.advance()
            rhs = self.parse_unary(depth + 1)
            self._expect_type(lhs, "num", f"operator '{op.text}'", op.pos)
            self._expect_type(rhs, "num", f"operator '{op.text}'", op.pos)
            lhs = "num"
        return lhs

    def parse_unary(self, depth):
        self.check_depth(depth, self.peek().pos)
        if self.peek().kind in ("BANG", "MINUS", "PLUS"):
            op = self.advance()
            operand = self.parse_unary(depth + 1)
            if op.kind == "BANG":
                self._expect_type(operand, "bool", "operator '!'", op.pos)
                return "bool"
            self._expect_type(operand, "num", f"unary '{op.text}'", op.pos)
            return "num"
        return self.parse_primary(depth + 1)

    def parse_primary(self, depth):
        self.check_depth(depth, self.peek().pos)
        tok = self.peek()
        if tok.kind in ("TRUE", "FALSE"):
            self.advance()
            return "bool"
        if tok.kind == "NUMBER":
            self.advance()
            return "num"
        if tok.kind == "STRING":
            self.advance()
            return "str"
        if tok.kind == "LPAREN":
            open_pos = self.advance().pos
            inner = self.parse_or(depth + 1)
            if self.peek().kind != "RPAREN":
                raise ExprError(f"missing closing ')' for '(' at position {open_pos}")
            self.advance()
            return inner
        if tok.kind == "IDENT":
            ident = self.advance()
            if self.peek().kind == "LPAREN":
                return self.parse_call(ident, depth + 1)
            if self.peek().kind == "DOT":
                self.advance()
                if self.peek().kind != "IDENT":
                    raise ExprError(f"expected key name after '{ident.text}.' at position {self.peek().pos}")
                field = self.advance()
                if self.peek().kind == "DOT":
                    raise ExprError(f"nested property access is not supported at position {self.peek().pos}")
                if ident.text == "global":
                    self.global_keys.add(field.text)
                    return "any"
                if ident.text == "local":
                    self.local_keys.add(field.text)
                    return self._local_type(field.text)
                raise ExprError(f"unknown namespace '{ident.text}' at position {ident.pos} (use 'global.' or 'local.')")
            if ident.text in ("global", "local"):
                raise ExprError(f"'{ident.text}' must be followed by '.<key>' at position {ident.pos}")
            self.local_keys.add(ident.text)
            return self._local_type(ident.text)
        raise ExprError(f"expected expression at position {tok.pos}")

    def _local_type(self, key):
        if self.local_types is None or key not in self.local_types:
            return "any"
        return BB_TYPE_TO_EXPR.get(self.local_types[key], "any")

    def parse_call(self, ident, depth):
        spec = BUILTINS.get(ident.text)
        if spec is None:
            raise ExprError(f"unknown function '{ident.text}' at position {ident.pos}")
        arity, ret_type, arg_types = spec
        open_pos = self.advance().pos
        args = []
        if self.peek().kind != "RPAREN":
            while True:
                args.append((self.peek().pos, self.parse_or(depth + 1)))
                if self.peek().kind == "COMMA":
                    self.advance()
                    continue
                break
        if self.peek().kind != "RPAREN":
            raise ExprError(f"missing closing ')' for call '{ident.text}' at position {open_pos}")
        self.advance()
        if len(args) != arity:
            raise ExprError(f"function '{ident.text}' expects {arity} argument(s), got {len(args)} at position {ident.pos}")
        for (arg_pos, actual), expected in zip(args, arg_types):
            self._expect_type(actual, expected, f"argument to '{ident.text}'", arg_pos)
        if ident.text == "has":
            self.uses_has = True
        return ret_type


def parse_expression(src, local_types=None):
    return _Parser(tokenize(src), local_types).parse()
