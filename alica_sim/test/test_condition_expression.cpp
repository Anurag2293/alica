#include <alica_sim/ConditionExpression.h>
#include <alica_sim/Match.h>
#include <alica_sim/PlanFiles.h>
#include <alica_sim/Runner.h>
#include <alica_sim/World.h>

#include <engine/BasicBehaviour.h>
#include <engine/IBehaviourCreator.h>
#include <engine/blackboard/Blackboard.h>

#include <gtest/gtest.h>
#include <yaml-cpp/yaml.h>

#include <any>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <limits>
#include <map>
#include <memory>
#include <sstream>
#include <string>
#include <vector>

namespace alica::sim
{
namespace
{

namespace fs = std::filesystem;

TEST(ConditionExpressionTest, LiteralsAndArithmetic)
{
    EXPECT_TRUE(ConditionExpression::parse("true").evaluate(nullptr, nullptr, nullptr));
    EXPECT_FALSE(ConditionExpression::parse("false").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("1 + 2 * 3 == 7").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("(1 + 2) * 3 == 9").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("5 / 2 == 2.5").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("7 % 4 == 3").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("-3 + +5 == 2").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("1.5e2 == 150").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("'hello' == \"hello\"").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("\"a\\nb\\t\\\"c\\\"\" != 'abc'").evaluate(nullptr, nullptr, nullptr));

    // Division or modulo by zero yields missing -> false, never crashes.
    EXPECT_FALSE(ConditionExpression::parse("1 / 0 == 0").evaluate(nullptr, nullptr, nullptr));
    EXPECT_FALSE(ConditionExpression::parse("1 % 0 == 0").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(std::holds_alternative<std::monostate>(ConditionExpression::parse("1 / 0").evaluateValue(nullptr, nullptr, nullptr)));
}

TEST(ConditionExpressionTest, ExactIntegerAndMixedComparisons)
{
    alica::Blackboard bb;
    {
        alica::LockedBlackboardRW w(bb);
        w.set("big_a", int64_t{9007199254740993LL});
        w.set("big_b", int64_t{9007199254740992LL});
        w.set("big_u", uint64_t{9007199254740993ULL});
        w.set("seq_max_i64", uint64_t{9223372036854775807ULL});
        w.set("offset_neg2", int64_t{-2});
        w.set("max_u", std::numeric_limits<uint64_t>::max());
        w.set("neg", int64_t{-1});
        w.set("zero_u", uint64_t{0});
        w.set("min_i64", std::numeric_limits<int64_t>::min());
        w.set("flag", true);
        w.set("mode", std::string("attack"));
    }

    // 2^53 + 1 != 2^53 (would be equal if promoted to double).
    EXPECT_TRUE(ConditionExpression::parse("big_a > big_b").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("big_a != big_b").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("big_a + 1 > big_a").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("big_a - 1 == big_b").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("big_u + 1 > big_u").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("1 + big_u > big_u").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("big_u % 2 == 1").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("big_u - 1 == big_b").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("max_u + neg < max_u").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("max_u % -2 == 1").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("seq_max_i64 - offset_neg2 > seq_max_i64").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("(seq_max_i64 - offset_neg2) % 2 == 1").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("min_i64 * -1 > seq_max_i64").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("neg < zero_u").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("zero_u > neg").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("min_i64 == -9223372036854775808").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("flag == true").evaluate(&bb, nullptr, nullptr));
    EXPECT_FALSE(ConditionExpression::parse("flag < true").evaluate(&bb, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("mode == 'attack' && mode < 'defend'").evaluate(&bb, nullptr, nullptr));
    EXPECT_FALSE(ConditionExpression::parse("mode == 1").evaluate(&bb, nullptr, nullptr));
}

TEST(ConditionExpressionTest, BlackboardScopingAndThreeValuedLogic)
{
    alica::Blackboard localBb;
    alica::Blackboard globalBb;
    {
        alica::LockedBlackboardRW lw(localBb);
        lw.set("threshold", 2.5);
        lw.set("active", false);
        lw.set("any_num", std::any{int64_t{42}});
        lw.set("opaque", std::any{std::vector<int>{1, 2, 3}});

        alica::LockedBlackboardRW gw(globalBb);
        gw.set("ball_x", 3.0);
        gw.set("ball_y", 4.0);
        gw.set("ball_in_own_half", false);
    }

    auto expr = ConditionExpression::parse("global.ball_x > local.threshold && !global.ball_in_own_half && any_num == 42");
    EXPECT_EQ(expr.localKeys(), (std::set<std::string>{"threshold", "any_num"}));
    EXPECT_EQ(expr.globalKeys(), (std::set<std::string>{"ball_x", "ball_in_own_half"}));
    EXPECT_TRUE(expr.evaluate(&localBb, nullptr, &globalBb));

    // Missing keys propagate through unary '!' instead of flipping to true.
    EXPECT_FALSE(ConditionExpression::parse("!global.missing_flag").evaluate(&localBb, nullptr, &globalBb));
    EXPECT_FALSE(ConditionExpression::parse("opaque == 1").evaluate(&localBb, nullptr, &globalBb));

    // Short-circuiting and Kleene three-valued logic with missing keys.
    EXPECT_FALSE(ConditionExpression::parse("has_global('missing') && global.missing > 0").evaluate(&localBb, nullptr, &globalBb));
    EXPECT_TRUE(ConditionExpression::parse("!has_global('missing') || global.missing > 0").evaluate(&localBb, nullptr, &globalBb));
    EXPECT_TRUE(ConditionExpression::parse("global.missing_flag || true").evaluate(&localBb, nullptr, &globalBb));
    EXPECT_TRUE(ConditionExpression::parse("true || global.missing_flag").evaluate(&localBb, nullptr, &globalBb));
    EXPECT_FALSE(ConditionExpression::parse("global.missing_flag && false").evaluate(&localBb, nullptr, &globalBb));
    EXPECT_FALSE(ConditionExpression::parse("false && global.missing_flag").evaluate(&localBb, nullptr, &globalBb));
    EXPECT_TRUE(std::holds_alternative<bool>(ConditionExpression::parse("global.missing_flag || true").evaluateValue(&localBb, nullptr, &globalBb)));
    EXPECT_TRUE(std::holds_alternative<bool>(ConditionExpression::parse("global.missing_flag && false").evaluateValue(&localBb, nullptr, &globalBb)));
    EXPECT_TRUE(ConditionExpression::parse("has('threshold') && !has('nope')").evaluate(&localBb, nullptr, &globalBb));
    EXPECT_TRUE(ConditionExpression::parse("has_global('ball_x') && !has_global('nope')").evaluate(&localBb, nullptr, &globalBb));
}

TEST(ConditionExpressionTest, MathBuiltins)
{
    EXPECT_TRUE(ConditionExpression::parse("abs(-3.5) == 3.5").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("sqrt(9) == 3").evaluate(nullptr, nullptr, nullptr));
    EXPECT_FALSE(ConditionExpression::parse("sqrt(-1) == 0").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("min(4, -2) == -2 && max(4, -2) == 4").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("hypot(3, 4) == 5").evaluate(nullptr, nullptr, nullptr));
    EXPECT_TRUE(ConditionExpression::parse("clamp(10, 0, 5) == 5 && clamp(-1, 0, 5) == 0").evaluate(nullptr, nullptr, nullptr));
    EXPECT_FALSE(ConditionExpression::parse("clamp(1, 5, 0) == 1").evaluate(nullptr, nullptr, nullptr));
}

TEST(ConditionExpressionTest, RejectsInvalidSyntax)
{
    const char* bad[] = {
            "",
            "   ",
            "1 +",
            "(1 + 2",
            "1 + 2)",
            "1 < 2 < 3",
            "foo.bar == 1",
            "global.a.b == 1",
            "global == 1",
            "local == 1",
            "unknown_fn(1)",
            "abs(1, 2)",
            "abs()",
            "state_time(1)",
            "123abc",
            "1.2.3",
            "1e",
            "\"unterminated",
            "'bad\\q'",
            "a = 1",
            "a & b",
            "a | b",
    };
    for (const char* src : bad) {
        EXPECT_THROW(ConditionExpression::parse(src), ExpressionError) << src;
    }

    // Nesting depth and length limits.
    EXPECT_THROW(ConditionExpression::parse(std::string(70, '(') + "true" + std::string(70, ')')), ExpressionError);
    EXPECT_THROW(ConditionExpression::parse(std::string(5000, ' ') + "true"), ExpressionError);
}

class ExprWorld : public World, public BlackboardAwareWorld
{
public:
    std::string name() const override { return "expr_world"; }
    std::string rulesVersion() const override { return "expr-0"; }
    void configure(const YAML::Node&, uint64_t) override {}

    std::any addAgent(const AgentSpec& spec) override
    {
        _agentIds.push_back(spec.id);
        return spec.id;
    }

    void attachBlackboard(int64_t agentId, alica::Blackboard& bb) override { _blackboards[agentId] = &bb; }

    void sense(alica::AlicaTime now) override
    {
        const double sec = static_cast<double>(now.inNanoseconds()) * 1e-9;
        for (auto& [id, bb] : _blackboards) {
            alica::LockedBlackboardRW w(*bb);
            w.set("time_sec", sec);
            w.set("ball_x", sec < 0.5 ? -2.0 : 4.0);
        }
    }

    void step(alica::AlicaTime, alica::AlicaTime) override {}
    bool finished() const override { return false; }
    void writeHeader(JsonWriter&) const override {}
    void writeFrame(JsonWriter&) const override {}
    void writeResult(JsonWriter& w) const override { w.field("agents", static_cast<int>(_agentIds.size())); }

private:
    std::vector<int64_t> _agentIds;
    std::map<int64_t, alica::Blackboard*> _blackboards;
};

void writeTextFile(const fs::path& path, const std::string& content)
{
    fs::create_directories(path.parent_path());
    std::ofstream out(path);
    out << content;
}

TEST(ConditionExpressionTest, RunsExpressionConditionsAndDefaultPlansEndToEnd)
{
    const fs::path dir = fs::temp_directory_path() / "alica_sim_expr_e2e";
    fs::remove_all(dir);
    fs::create_directories(dir);

    writeTextFile(dir / "TaskRepository.tsk", R"({
      "comment": "",
      "id": 100,
      "name": "TaskRepository",
      "tasks": [
        {"comment": "", "id": 101, "name": "Play", "taskRepository": 100},
        {"comment": "", "id": 102, "name": "Sub", "taskRepository": 100}
      ]
    })");

    writeTextFile(dir / "RoleSet.rst", R"({
      "comment": "",
      "defaultPriority": 0.5,
      "defaultRoleSet": true,
      "id": 200,
      "name": "RoleSet",
      "roles": [
        {"characteristics": [], "comment": "", "id": 201, "name": "Player", "roleSet": 200,
         "taskPriorities": {"TaskRepository.tsk#101": 0.9, "TaskRepository.tsk#102": 0.9}}
      ]
    })");

    writeTextFile(dir / "ConditionRepository.cnd", R"json({
      "comment": "",
      "id": 300,
      "name": "ConditionRepository",
      "conditions": [
        {
          "blackboard": [
            {"access": "input", "comment": "", "defaultValue": null, "id": 302, "key": "thresh", "type": "double"}
          ],
          "comment": "",
          "conditionRepository": 300,
          "conditionString": "global.ball_x > thresh",
          "id": 301,
          "libraryName": "alica_expr",
          "name": "BallPastThresh"
        },
        {
          "blackboard": [],
          "comment": "",
          "conditionRepository": 300,
          "conditionString": "any_child_success()",
          "id": 303,
          "libraryName": "alica_expr",
          "name": "SubDone"
        },
        {
          "blackboard": [],
          "comment": "",
          "conditionRepository": 300,
          "conditionString": "state_time() >= 0.2",
          "id": 304,
          "libraryName": "alica_expr",
          "name": "After200ms"
        }
      ]
    })json");

    writeTextFile(dir / "Mark.beh", R"json({
      "blackboard": [
        {"access": "input", "comment": "", "defaultValue": null, "id": 601, "key": "tag", "type": "std::string"}
      ],
      "comment": "",
      "deferring": 0,
      "eventDriven": false,
      "frequency": 30,
      "id": 600,
      "implementationName": "Mark",
      "inheritBlackboard": false,
      "isInterface": false,
      "libraryName": "",
      "name": "Mark",
      "postCondition": null,
      "preCondition": null,
      "runtimeCondition": null,
      "variables": []
    })json");

    // Child plan with empty implementationName, PreCondition on global.ball_x, and state_time() transition to Success.
    writeTextFile(dir / "AttackSub.pml", R"json({
      "blackboard": [],
      "comment": "",
      "entryPoints": [
        {"comment": "", "id": 501, "isDynamic": false, "maxCardinality": 2147483647, "minCardinality": 0, "name": "", "plan": 500, "positionWeb": {"x": 0, "y": 0}, "state": 502, "successRequired": false, "task": "TaskRepository.tsk#102"}
      ],
      "frequency": 0,
      "id": 500,
      "implementationName": "",
      "inheritBlackboard": false,
      "isInterface": false,
      "libraryName": "",
      "masterPlan": false,
      "name": "AttackSub",
      "preCondition": {"comment": "", "conditionString": "global.ball_x > 0", "enabled": true, "id": 510, "libraryName": "alica_expr", "name": "PreAttack", "quantifiers": [], "variables": []},
      "runtimeCondition": {"comment": "", "conditionString": "global.ball_x > 0", "enabled": true, "id": 511, "libraryName": "alica_expr", "name": "RtAttack", "quantifiers": [], "variables": []},
      "states": [
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "Mark.beh#600", "comment": "", "configuration": null, "id": 520, "keyMapping": {"input": [{"childKey": "tag", "parentKey": null, "value": "AttackHold"}], "output": []}, "name": ""}], "entryPoint": 501, "id": 502, "inTransitions": [], "name": "Hold", "outTransitions": [504], "parentPlan": 500, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": null, "id": 503, "inTransitions": [504], "name": "Success", "outTransitions": [], "parentPlan": 500, "positionWeb": {"x": 0, "y": 0}, "postCondition": null, "success": true, "type": "TerminalState", "variableBindings": []}
      ],
      "synchronisations": [],
      "transitions": [
        {"comment": "", "condition": "ConditionRepository.cnd#304", "id": 504, "inState": 502, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 503, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 505, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null}
      ],
      "utilityThreshold": 0.1,
      "variables": []
    })json");

    // Master plan with empty implementationName, Wait -> Attack (on global.ball_x > thresh) -> Done (on any_child_success()).
    writeTextFile(dir / "ExprMaster.pml", R"json({
      "blackboard": [
        {"access": "protected", "comment": "", "defaultValue": "1.0", "id": 410, "key": "limit", "type": "double"}
      ],
      "comment": "",
      "entryPoints": [
        {"comment": "", "id": 401, "isDynamic": false, "maxCardinality": 2147483647, "minCardinality": 0, "name": "", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "state": 402, "successRequired": false, "task": "TaskRepository.tsk#101"}
      ],
      "frequency": 0,
      "id": 400,
      "implementationName": "",
      "inheritBlackboard": false,
      "isInterface": false,
      "libraryName": "",
      "masterPlan": true,
      "name": "ExprMaster",
      "preCondition": null,
      "runtimeCondition": null,
      "states": [
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "Mark.beh#600", "comment": "", "configuration": null, "id": 421, "keyMapping": {"input": [{"childKey": "tag", "parentKey": null, "value": "Wait"}], "output": []}, "name": ""}], "entryPoint": 401, "id": 402, "inTransitions": [], "name": "Wait", "outTransitions": [405], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "AttackSub.pml#500", "comment": "", "configuration": null, "id": 420, "keyMapping": {"input": [], "output": []}, "name": ""}], "entryPoint": null, "id": 403, "inTransitions": [405], "name": "Attack", "outTransitions": [406], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "Mark.beh#600", "comment": "", "configuration": null, "id": 422, "keyMapping": {"input": [{"childKey": "tag", "parentKey": null, "value": "Done"}], "output": []}, "name": ""}], "entryPoint": null, "id": 404, "inTransitions": [406], "name": "Done", "outTransitions": [], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []}
      ],
      "synchronisations": [],
      "transitions": [
        {"comment": "", "condition": "ConditionRepository.cnd#301", "id": 405, "inState": 402, "keyMapping": {"input": [{"childKey": "thresh", "parentKey": "limit", "value": null}], "output": []}, "name": "", "outState": 403, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 407, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null},
        {"comment": "", "condition": "ConditionRepository.cnd#303", "id": 406, "inState": 403, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 404, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 408, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null}
      ],
      "utilityThreshold": 0.1,
      "variables": []
    })json");

    // No shared libraries are required for pure-expression default plans.
    EXPECT_TRUE(planTreeLibraries({dir.string()}, "ExprMaster").empty());

    std::vector<std::pair<double, std::string>> entered;

    class MarkBehaviour : public alica::BasicBehaviour
    {
    public:
        MarkBehaviour(alica::BehaviourContext& ctx, std::vector<std::pair<double, std::string>>& log)
                : BasicBehaviour(ctx)
                , _log(log)
        {
        }
        void initialiseParameters() override
        {
            const std::string tag = alica::LockedBlackboardRO(*getBlackboard()).get<std::string>("tag");
            const double t = alica::LockedBlackboardRO(*getGlobalBlackboard()).get<double>("time_sec");
            _log.emplace_back(t, tag);
        }

    private:
        std::vector<std::pair<double, std::string>>& _log;
    };

    class MarkBehaviourCreator : public alica::IBehaviourCreator
    {
    public:
        explicit MarkBehaviourCreator(std::vector<std::pair<double, std::string>>& log)
                : _log(log)
        {
        }
        std::unique_ptr<alica::BasicBehaviour> createBehaviour(int64_t, alica::BehaviourContext& ctx) override
        {
            return std::make_unique<MarkBehaviour>(ctx, _log);
        }

    private:
        std::vector<std::pair<double, std::string>>& _log;
    };

    class MarkTeamFactory : public DynamicTeamFactory
    {
    public:
        MarkTeamFactory(const TeamConfig& team, std::vector<std::pair<double, std::string>>& log)
                : DynamicTeamFactory(team)
                , _log(log)
        {
        }
        alica::AlicaCreators creators() override
        {
            alica::AlicaCreators c = DynamicTeamFactory::creators();
            return alica::AlicaCreators(std::move(c.conditionCreator), std::move(c.utilityCreator), std::move(c.constraintCreator),
                    std::make_unique<MarkBehaviourCreator>(_log), std::move(c.planCreator), std::move(c.transitionConditionCreator));
        }

    private:
        std::vector<std::pair<double, std::string>>& _log;
    };

    std::ostringstream yaml;
    yaml << "{world: {plugin: expr_world}, seed: 1, dt: 0.01, duration: 1.0, recordEvery: 10, "
         << "engine: {Alica.EngineFrequency: 20}, "
         << "teams: [{name: Blue, plans: \"" << dir.string() << "\", masterPlan: ExprMaster, "
         << "players: [{name: p1, id: 1, local: {DefaultRole: Player}}]}]}";

    MatchConfig config = parseMatchConfig(YAML::Load(yaml.str()), dir.string());
    std::ostringstream replay;
    MatchOptions opts;
    opts.replay = &replay;
    Match match(
            config, std::make_unique<ExprWorld>(), [&](const TeamConfig& team) { return std::make_unique<MarkTeamFactory>(team, entered); }, opts);
    runMatch(match, 0);

    ASSERT_EQ(entered.size(), 3u);
    EXPECT_EQ(entered[0].second, "Wait");
    EXPECT_DOUBLE_EQ(entered[0].first, 0.0);
    EXPECT_EQ(entered[1].second, "AttackHold");
    EXPECT_GE(entered[1].first, 0.5); // ball_x flips to 4.0 at t = 0.5s
    EXPECT_EQ(entered[2].second, "Done");
    EXPECT_GE(entered[2].first - entered[1].first, 0.2); // state_time() >= 0.2s in AttackSub

    fs::remove_all(dir);
}

TEST(ConditionExpressionTest, InvalidExpressionFailsMatchStart)
{
    const fs::path dir = fs::temp_directory_path() / "alica_sim_expr_bad";
    fs::remove_all(dir);
    fs::create_directories(dir);

    writeTextFile(dir / "TaskRepository.tsk",
            R"({"comment": "", "id": 100, "name": "TaskRepository", "tasks": [{"comment": "", "id": 101, "name": "Play", "taskRepository": 100}]})");
    writeTextFile(dir / "RoleSet.rst",
            R"({"comment": "", "defaultPriority": 0.5, "defaultRoleSet": true, "id": 200, "name": "RoleSet", "roles": [{"characteristics": [], "comment": "", "id": 201, "name": "Player", "roleSet": 200, "taskPriorities": {"TaskRepository.tsk#101": 0.9}}]})");
    writeTextFile(dir / "ConditionRepository.cnd",
            R"({"comment": "", "id": 300, "name": "ConditionRepository", "conditions": [{"blackboard": [], "comment": "", "conditionRepository": 300, "conditionString": "1 + ", "id": 301, "libraryName": "alica_expr", "name": "Broken"}]})");
    writeTextFile(dir / "BadMaster.pml", R"({
      "blackboard": [], "comment": "",
      "entryPoints": [{"comment": "", "id": 401, "isDynamic": false, "maxCardinality": 2147483647, "minCardinality": 0, "name": "", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "state": 402, "successRequired": false, "task": "TaskRepository.tsk#101"}],
      "frequency": 0, "id": 400, "implementationName": "", "inheritBlackboard": false, "isInterface": false, "libraryName": "", "masterPlan": true, "name": "BadMaster",
      "preCondition": null, "runtimeCondition": null,
      "states": [
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": 401, "id": 402, "inTransitions": [], "name": "A", "outTransitions": [404], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": null, "id": 403, "inTransitions": [404], "name": "B", "outTransitions": [], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []}
      ],
      "synchronisations": [],
      "transitions": [{"comment": "", "condition": "ConditionRepository.cnd#301", "id": 404, "inState": 402, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 403, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 405, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null}],
      "utilityThreshold": 0.1, "variables": []
    })");

    std::ostringstream yaml;
    yaml << "{world: {plugin: expr_world}, seed: 1, dt: 0.01, duration: 0.5, "
         << "teams: [{name: Blue, plans: \"" << dir.string() << "\", masterPlan: BadMaster, "
         << "players: [{name: p1, id: 1, local: {DefaultRole: Player}}]}]}";
    MatchConfig config = parseMatchConfig(YAML::Load(yaml.str()), dir.string());
    Match match(config, std::make_unique<ExprWorld>(), [](const TeamConfig& team) { return std::make_unique<DynamicTeamFactory>(team); });
    EXPECT_THROW(match.start(), ExpressionError);

    fs::remove_all(dir);
}

TEST(ConditionExpressionTest, RuntimeAbortTriggersAnyChildFailureAndDefaultConditionExprRuns)
{
    const fs::path dir = fs::temp_directory_path() / "alica_sim_expr_abort";
    fs::remove_all(dir);
    fs::create_directories(dir);

    writeTextFile(dir / "TaskRepository.tsk", R"json({
      "comment": "", "id": 100, "name": "TaskRepository",
      "tasks": [
        {"comment": "", "id": 101, "name": "Play", "taskRepository": 100},
        {"comment": "", "id": 102, "name": "Sub", "taskRepository": 100}
      ]
    })json");
    writeTextFile(dir / "RoleSet.rst", R"json({
      "comment": "", "defaultPriority": 0.5, "defaultRoleSet": true, "id": 200, "name": "RoleSet",
      "roles": [{"characteristics": [], "comment": "", "id": 201, "name": "Player", "roleSet": 200,
                 "taskPriorities": {"TaskRepository.tsk#101": 0.9, "TaskRepository.tsk#102": 0.9}}]
    })json");
    writeTextFile(dir / "ConditionRepository.cnd", R"json({
      "comment": "", "id": 300, "name": "ConditionRepository",
      "conditions": [
        {"blackboard": [], "comment": "", "conditionRepository": 300, "conditionString": "true",
         "id": 301, "libraryName": "alica_expr", "name": "DefaultCondition"},
        {"blackboard": [], "comment": "", "conditionRepository": 300, "conditionString": "any_child_failure() && child_failure('AbortSub')",
         "id": 302, "libraryName": "alica_expr", "name": "SubAborted"}
      ]
    })json");
    writeTextFile(dir / "Mark.beh", R"json({
      "blackboard": [{"access": "input", "comment": "", "defaultValue": null, "id": 601, "key": "tag", "type": "std::string"}],
      "comment": "", "deferring": 0, "eventDriven": false, "frequency": 30, "id": 600, "implementationName": "Mark",
      "inheritBlackboard": false, "isInterface": false, "libraryName": "", "name": "Mark",
      "postCondition": null, "preCondition": null, "runtimeCondition": null, "variables": []
    })json");
    // AbortSub starts while ball_x < 0 (t < 0.5s), then its runtimeCondition turns false at t = 0.5s.
    writeTextFile(dir / "AbortSub.pml", R"json({
      "blackboard": [], "comment": "",
      "entryPoints": [{"comment": "", "id": 501, "isDynamic": false, "maxCardinality": 2147483647, "minCardinality": 0, "name": "", "plan": 500, "positionWeb": {"x": 0, "y": 0}, "state": 502, "successRequired": false, "task": "TaskRepository.tsk#102"}],
      "frequency": 0, "id": 500, "implementationName": "", "inheritBlackboard": false, "isInterface": false, "libraryName": "", "masterPlan": false, "name": "AbortSub",
      "preCondition": {"comment": "", "conditionString": "global.ball_x < 0", "enabled": true, "id": 510, "libraryName": "alica_expr", "name": "Pre", "quantifiers": [], "variables": []},
      "runtimeCondition": {"comment": "", "conditionString": "global.ball_x < 0", "enabled": true, "id": 511, "libraryName": "alica_expr", "name": "Rt", "quantifiers": [], "variables": []},
      "states": [{"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "Mark.beh#600", "comment": "", "configuration": null, "id": 520, "keyMapping": {"input": [{"childKey": "tag", "parentKey": null, "value": "InSub"}], "output": []}, "name": ""}], "entryPoint": 501, "id": 502, "inTransitions": [], "name": "Run", "outTransitions": [], "parentPlan": 500, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []}],
      "synchronisations": [], "transitions": [], "utilityThreshold": 0.1, "variables": []
    })json");
    // Master starts in Boot, transitions immediately via DefaultCondition(expr: "true") into RunSub,
    // and recovers into Recovered when AbortSub's runtime condition fails.
    writeTextFile(dir / "AbortMaster.pml", R"json({
      "blackboard": [], "comment": "",
      "entryPoints": [{"comment": "", "id": 401, "isDynamic": false, "maxCardinality": 2147483647, "minCardinality": 0, "name": "", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "state": 402, "successRequired": false, "task": "TaskRepository.tsk#101"}],
      "frequency": 0, "id": 400, "implementationName": "", "inheritBlackboard": false, "isInterface": false, "libraryName": "", "masterPlan": true, "name": "AbortMaster",
      "preCondition": null, "runtimeCondition": null,
      "states": [
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": 401, "id": 402, "inTransitions": [], "name": "Boot", "outTransitions": [405], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "AbortSub.pml#500", "comment": "", "configuration": null, "id": 420, "keyMapping": {"input": [], "output": []}, "name": ""}], "entryPoint": null, "id": 403, "inTransitions": [405], "name": "RunSub", "outTransitions": [406], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "Mark.beh#600", "comment": "", "configuration": null, "id": 421, "keyMapping": {"input": [{"childKey": "tag", "parentKey": null, "value": "Recovered"}], "output": []}, "name": ""}], "entryPoint": null, "id": 404, "inTransitions": [406], "name": "Recovered", "outTransitions": [], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []}
      ],
      "synchronisations": [],
      "transitions": [
        {"comment": "", "condition": "ConditionRepository.cnd#301", "id": 405, "inState": 402, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 403, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 407, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null},
        {"comment": "", "condition": "ConditionRepository.cnd#302", "id": 406, "inState": 403, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 404, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 408, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null}
      ],
      "utilityThreshold": 0.1, "variables": []
    })json");

    std::vector<std::string> entered;
    class TagBeh : public alica::BasicBehaviour
    {
    public:
        TagBeh(alica::BehaviourContext& ctx, std::vector<std::string>& log)
                : BasicBehaviour(ctx)
                , _log(log)
        {
        }
        void initialiseParameters() override { _log.push_back(alica::LockedBlackboardRO(*getBlackboard()).get<std::string>("tag")); }

    private:
        std::vector<std::string>& _log;
    };
    class TagCreator : public alica::IBehaviourCreator
    {
    public:
        explicit TagCreator(std::vector<std::string>& log)
                : _log(log)
        {
        }
        std::unique_ptr<alica::BasicBehaviour> createBehaviour(int64_t, alica::BehaviourContext& ctx) override { return std::make_unique<TagBeh>(ctx, _log); }

    private:
        std::vector<std::string>& _log;
    };
    class TagFactory : public DynamicTeamFactory
    {
    public:
        TagFactory(const TeamConfig& team, std::vector<std::string>& log)
                : DynamicTeamFactory(team)
                , _log(log)
        {
        }
        alica::AlicaCreators creators() override
        {
            alica::AlicaCreators c = DynamicTeamFactory::creators();
            return alica::AlicaCreators(std::move(c.conditionCreator), std::move(c.utilityCreator), std::move(c.constraintCreator),
                    std::make_unique<TagCreator>(_log), std::move(c.planCreator), std::move(c.transitionConditionCreator));
        }

    private:
        std::vector<std::string>& _log;
    };

    std::ostringstream yaml;
    yaml << "{world: {plugin: expr_world}, seed: 1, dt: 0.01, duration: 0.8, "
         << "engine: {Alica.EngineFrequency: 20}, "
         << "teams: [{name: Blue, plans: \"" << dir.string() << "\", masterPlan: AbortMaster, "
         << "players: [{name: p1, id: 1, local: {DefaultRole: Player}}]}]}";
    MatchConfig config = parseMatchConfig(YAML::Load(yaml.str()), dir.string());
    Match match(config, std::make_unique<ExprWorld>(), [&](const TeamConfig& team) { return std::make_unique<TagFactory>(team, entered); });
    runMatch(match, 0);

    EXPECT_EQ(entered, (std::vector<std::string>{"InSub", "Recovered"}));
    fs::remove_all(dir);
}

TEST(ConditionExpressionTest, LegacyDefaultConditionWithConditionStringUsesBuiltinCallback)
{
    const fs::path dir = fs::temp_directory_path() / "alica_sim_legacy_default_cond";
    fs::remove_all(dir);
    fs::create_directories(dir);

    writeTextFile(dir / "TaskRepository.tsk",
            R"json({"comment": "", "id": 100, "name": "TaskRepository", "tasks": [{"comment": "", "id": 101, "name": "Play", "taskRepository": 100}]})json");
    writeTextFile(dir / "RoleSet.rst",
            R"json({"comment": "", "defaultPriority": 0.5, "defaultRoleSet": true, "id": 200, "name": "RoleSet", "roles": [{"characteristics": [], "comment": "", "id": 201, "name": "Player", "roleSet": 200, "taskPriorities": {"TaskRepository.tsk#101": 0.9}}]})json");
    writeTextFile(dir / "ConditionRepository.cnd", R"json({
      "comment": "", "id": 300, "name": "ConditionRepository",
      "conditions": [{"blackboard": [], "comment": "", "conditionRepository": 300, "conditionString": "false", "id": 301, "libraryName": "", "name": "DefaultCondition"}]
    })json");
    writeTextFile(dir / "LegacyMaster.pml", R"json({
      "blackboard": [], "comment": "",
      "entryPoints": [{"comment": "", "id": 401, "isDynamic": false, "maxCardinality": 2147483647, "minCardinality": 0, "name": "", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "state": 402, "successRequired": false, "task": "TaskRepository.tsk#101"}],
      "frequency": 0, "id": 400, "implementationName": "", "inheritBlackboard": false, "isInterface": false, "libraryName": "", "masterPlan": true, "name": "LegacyMaster",
      "preCondition": null, "runtimeCondition": null,
      "states": [
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": 401, "id": 402, "inTransitions": [], "name": "A", "outTransitions": [404], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": null, "id": 403, "inTransitions": [404], "name": "B", "outTransitions": [], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []}
      ],
      "synchronisations": [],
      "transitions": [{"comment": "", "condition": "ConditionRepository.cnd#301", "id": 404, "inState": 402, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 403, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 405, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null}],
      "utilityThreshold": 0.1, "variables": []
    })json");

    std::ostringstream yaml;
    yaml << "{world: {plugin: expr_world}, seed: 1, dt: 0.01, duration: 0.2, "
         << "teams: [{name: Blue, plans: \"" << dir.string() << "\", masterPlan: LegacyMaster, "
         << "players: [{name: p1, id: 1, local: {DefaultRole: Player}}]}]}";
    MatchConfig config = parseMatchConfig(YAML::Load(yaml.str()), dir.string());
    Match match(config, std::make_unique<ExprWorld>(), [](const TeamConfig& team) { return std::make_unique<DynamicTeamFactory>(team); });
    EXPECT_NO_THROW(runMatch(match, 0));
    fs::remove_all(dir);
}

TEST(ConditionExpressionTest, NonParticipatingThirdAgentDoesNotStallSyncTransition)
{
    const fs::path dir = fs::temp_directory_path() / "alica_sim_sync_third_agent";
    fs::remove_all(dir);
    fs::create_directories(dir);

    writeTextFile(dir / "TaskRepository.tsk", R"json({
      "comment": "", "id": 100, "name": "TaskRepository",
      "tasks": [
        {"comment": "", "id": 104, "name": "Play", "taskRepository": 100},
        {"comment": "", "id": 101, "name": "Attack", "taskRepository": 100},
        {"comment": "", "id": 102, "name": "Support", "taskRepository": 100},
        {"comment": "", "id": 103, "name": "Keep", "taskRepository": 100}
      ]
    })json");
    writeTextFile(dir / "RoleSet.rst", R"json({
      "comment": "", "defaultPriority": 0.5, "defaultRoleSet": true, "id": 200, "name": "RoleSet",
      "roles": [
        {"characteristics": [], "comment": "", "id": 201, "name": "Striker", "roleSet": 200, "taskPriorities": {"TaskRepository.tsk#104": 0.9, "TaskRepository.tsk#101": 0.95, "TaskRepository.tsk#102": 0.1, "TaskRepository.tsk#103": 0.1}},
        {"characteristics": [], "comment": "", "id": 202, "name": "Supporter", "roleSet": 200, "taskPriorities": {"TaskRepository.tsk#104": 0.9, "TaskRepository.tsk#101": 0.1, "TaskRepository.tsk#102": 0.95, "TaskRepository.tsk#103": 0.1}},
        {"characteristics": [], "comment": "", "id": 203, "name": "Keeper", "roleSet": 200, "taskPriorities": {"TaskRepository.tsk#104": 0.9, "TaskRepository.tsk#101": 0.1, "TaskRepository.tsk#102": 0.1, "TaskRepository.tsk#103": 0.95}}
      ]
    })json");
    writeTextFile(dir / "ConditionRepository.cnd", R"json({
      "comment": "", "id": 300, "name": "ConditionRepository",
      "conditions": [
        {"blackboard": [], "comment": "", "conditionRepository": 300, "conditionString": "global.ball_x > 0.0", "id": 301, "libraryName": "alica_expr", "name": "GoSync"},
        {"blackboard": [], "comment": "", "conditionRepository": 300, "conditionString": "global.ball_x < 0.0", "id": 302, "libraryName": "alica_expr", "name": "ResetSync"}
      ]
    })json");
    writeTextFile(dir / "TagBeh.beh", R"json({
      "blackboard": [{"access": "input", "comment": "", "defaultValue": "", "id": 501, "key": "tag", "type": "std::string"}],
      "comment": "", "deferring": 0, "eventDriven": false, "frequency": 20, "id": 500, "implementationName": "TagBeh",
      "inheritBlackboard": false, "libraryName": "", "name": "TagBeh",
      "postCondition": null, "preCondition": null, "runtimeCondition": null, "variables": []
    })json");
    writeTextFile(dir / "SyncMaster.pml", R"json({
      "blackboard": [], "comment": "",
      "entryPoints": [{"comment": "", "id": 601, "isDynamic": false, "maxCardinality": 2147483647, "minCardinality": 0, "name": "", "plan": 600, "positionWeb": {"x": 0, "y": 0}, "state": 602, "successRequired": false, "task": "TaskRepository.tsk#104"}],
      "frequency": 0, "id": 600, "implementationName": "", "inheritBlackboard": false, "isInterface": false, "libraryName": "", "masterPlan": true, "name": "SyncMaster",
      "preCondition": null, "runtimeCondition": null,
      "states": [
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "SyncTeam.pml#400", "comment": "", "configuration": null, "id": 603, "keyMapping": {"input": [], "output": []}, "name": "Team"}], "entryPoint": 601, "id": 602, "inTransitions": [], "name": "Root", "outTransitions": [], "parentPlan": 600, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []}
      ],
      "synchronisations": [], "transitions": [], "utilityThreshold": 0.1, "variables": []
    })json");
    writeTextFile(dir / "SyncTeam.pml", R"json({
      "blackboard": [
        {"access": "protected", "comment": "", "defaultValue": "StrikerPass", "id": 491, "key": "s_tag", "type": "std::string"},
        {"access": "protected", "comment": "", "defaultValue": "SupporterReceive", "id": 492, "key": "r_tag", "type": "std::string"}
      ],
      "comment": "",
      "entryPoints": [
        {"comment": "", "id": 401, "isDynamic": false, "maxCardinality": 1, "minCardinality": 0, "name": "", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "state": 411, "successRequired": false, "task": "TaskRepository.tsk#101"},
        {"comment": "", "id": 402, "isDynamic": false, "maxCardinality": 1, "minCardinality": 0, "name": "", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "state": 413, "successRequired": false, "task": "TaskRepository.tsk#102"},
        {"comment": "", "id": 403, "isDynamic": false, "maxCardinality": 1, "minCardinality": 0, "name": "", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "state": 415, "successRequired": false, "task": "TaskRepository.tsk#103"}
      ],
      "frequency": 0, "id": 400, "implementationName": "", "inheritBlackboard": false, "isInterface": false, "libraryName": "", "masterPlan": false, "name": "SyncTeam",
      "preCondition": null, "runtimeCondition": null,
      "states": [
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": 401, "id": 411, "inTransitions": [433], "name": "Prepare", "outTransitions": [431], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "TagBeh.beh#500", "comment": "", "configuration": null, "id": 421, "keyMapping": {"input": [{"childKey": "tag", "parentKey": null, "value": "StrikerPass"}], "output": []}, "name": "W1"}], "entryPoint": null, "id": 412, "inTransitions": [431], "name": "Pass", "outTransitions": [433], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": 402, "id": 413, "inTransitions": [434], "name": "Open", "outTransitions": [432], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "TagBeh.beh#500", "comment": "", "configuration": null, "id": 423, "keyMapping": {"input": [{"childKey": "tag", "parentKey": null, "value": "SupporterReceive"}], "output": []}, "name": "W2"}], "entryPoint": null, "id": 414, "inTransitions": [432], "name": "Receive", "outTransitions": [434], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": 403, "id": 415, "inTransitions": [], "name": "Guard", "outTransitions": [], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []}
      ],
      "synchronisations": [
        {"comment": "", "failOnSyncTimeout": false, "id": 440, "name": "PassSync", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "syncTimeout": 2000, "syncedTransitions": [431, 432], "talkTimeout": 50}
      ],
      "transitions": [
        {"comment": "", "condition": "ConditionRepository.cnd#301", "id": 431, "inState": 411, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 412, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 451, "name": "", "quantifiers": [], "variables": []}, "synchronisation": 440},
        {"comment": "", "condition": "ConditionRepository.cnd#301", "id": 432, "inState": 413, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 414, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 452, "name": "", "quantifiers": [], "variables": []}, "synchronisation": 440},
        {"comment": "", "condition": "ConditionRepository.cnd#302", "id": 433, "inState": 412, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 411, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 453, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null},
        {"comment": "", "condition": "ConditionRepository.cnd#302", "id": 434, "inState": 414, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 413, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 454, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null}
      ],
      "utilityThreshold": 0.1, "variables": []
    })json");

    class PulseWorld : public World, public BlackboardAwareWorld
    {
    public:
        std::string name() const override { return "pulse"; }
        std::string rulesVersion() const override { return "1"; }
        void configure(const YAML::Node&, uint64_t) override {}
        std::any addAgent(const AgentSpec& spec) override { return spec.id; }
        void attachBlackboard(int64_t agentId, alica::Blackboard& bb) override { _bbs[agentId] = &bb; }
        void sense(alica::AlicaTime now) override
        {
            const int64_t tMs = now.inMilliseconds();
            // Two sync windows: [100ms, 300ms) and [450ms, 700ms).
            const double val = ((tMs >= 100 && tMs < 300) || tMs >= 450) ? 1.0 : -1.0;
            for (auto& [id, bb] : _bbs) {
                alica::LockedBlackboardRW w(*bb);
                w.set("ball_x", val);
            }
        }
        void step(alica::AlicaTime, alica::AlicaTime) override {}
        bool finished() const override { return false; }
        void writeHeader(JsonWriter&) const override {}
        void writeFrame(JsonWriter&) const override {}
        void writeResult(JsonWriter&) const override {}

    private:
        std::map<int64_t, alica::Blackboard*> _bbs;
    };

    std::vector<std::string> entered;
    class TagBeh : public alica::BasicBehaviour
    {
    public:
        TagBeh(alica::BehaviourContext& ctx, std::vector<std::string>& log)
                : alica::BasicBehaviour(ctx)
                , _log(log)
        {
        }
        void run() override {}
        void initialiseParameters() override { _log.push_back(alica::LockedBlackboardRO(*getBlackboard()).get<std::string>("tag")); }

    private:
        std::vector<std::string>& _log;
    };
    class TagCreator : public alica::IBehaviourCreator
    {
    public:
        explicit TagCreator(std::vector<std::string>& log)
                : _log(log)
        {
        }
        std::unique_ptr<alica::BasicBehaviour> createBehaviour(int64_t, alica::BehaviourContext& ctx) override { return std::make_unique<TagBeh>(ctx, _log); }

    private:
        std::vector<std::string>& _log;
    };
    class TagFactory : public DynamicTeamFactory
    {
    public:
        TagFactory(const TeamConfig& team, std::vector<std::string>& log)
                : DynamicTeamFactory(team)
                , _log(log)
        {
        }
        alica::AlicaCreators creators() override
        {
            alica::AlicaCreators c = DynamicTeamFactory::creators();
            return alica::AlicaCreators(std::move(c.conditionCreator), std::move(c.utilityCreator), std::move(c.constraintCreator),
                    std::make_unique<TagCreator>(_log), std::move(c.planCreator), std::move(c.transitionConditionCreator));
        }

    private:
        std::vector<std::string>& _log;
    };

    std::ostringstream yaml;
    yaml << "{world: {plugin: pulse_world}, seed: 1, dt: 0.01, duration: 0.8, "
         << "engine: {Alica.EngineFrequency: 30}, "
         << "teams: [{name: Blue, plans: \"" << dir.string() << "\", masterPlan: SyncMaster, players: ["
         << "{name: striker, id: 1, local: {DefaultRole: Striker}},"
         << "{name: supporter, id: 2, local: {DefaultRole: Supporter}},"
         << "{name: keeper, id: 3, local: {DefaultRole: Keeper}}]}]}";
    MatchConfig config = parseMatchConfig(YAML::Load(yaml.str()), dir.string());
    Match match(config, std::make_unique<PulseWorld>(), [&](const TeamConfig& team) { return std::make_unique<TagFactory>(team, entered); });
    runMatch(match, 0);

    int strikerCount = 0;
    int supporterCount = 0;
    for (const std::string& tag : entered) {
        if (tag == "StrikerPass") {
            ++strikerCount;
        } else if (tag == "SupporterReceive") {
            ++supporterCount;
        }
    }
    EXPECT_EQ(strikerCount, 2);
    EXPECT_EQ(supporterCount, 2);
    fs::remove_all(dir);
}

TEST(ConditionExpressionTest, AbortedSyncCompletionIsNotConsumedOnLaterReentry)
{
    const fs::path dir = fs::temp_directory_path() / "alica_sim_sync_stale_token";
    fs::remove_all(dir);
    fs::create_directories(dir);

    writeTextFile(dir / "TaskRepository.tsk", R"json({
      "comment": "", "id": 100, "name": "TaskRepository",
      "tasks": [
        {"comment": "", "id": 104, "name": "Play", "taskRepository": 100},
        {"comment": "", "id": 101, "name": "Attack", "taskRepository": 100},
        {"comment": "", "id": 102, "name": "Support", "taskRepository": 100}
      ]
    })json");
    writeTextFile(dir / "RoleSet.rst", R"json({
      "comment": "", "defaultPriority": 0.5, "defaultRoleSet": true, "id": 200, "name": "RoleSet",
      "roles": [
        {"characteristics": [], "comment": "", "id": 201, "name": "Striker", "roleSet": 200, "taskPriorities": {"TaskRepository.tsk#104": 0.9, "TaskRepository.tsk#101": 0.95, "TaskRepository.tsk#102": 0.1}},
        {"characteristics": [], "comment": "", "id": 202, "name": "Supporter", "roleSet": 200, "taskPriorities": {"TaskRepository.tsk#104": 0.9, "TaskRepository.tsk#101": 0.1, "TaskRepository.tsk#102": 0.95}}
      ]
    })json");
    writeTextFile(dir / "ConditionRepository.cnd", R"json({
      "comment": "", "id": 300, "name": "ConditionRepository",
      "conditions": [
        {"blackboard": [], "comment": "", "conditionRepository": 300, "conditionString": "global.enter_prepare", "id": 301, "libraryName": "alica_expr", "name": "EnterPrepare"},
        {"blackboard": [], "comment": "", "conditionRepository": 300, "conditionString": "global.abort_prepare", "id": 302, "libraryName": "alica_expr", "name": "AbortPrepare"},
        {"blackboard": [], "comment": "", "conditionRepository": 300, "conditionString": "global.striker_ready", "id": 303, "libraryName": "alica_expr", "name": "StrikerReady"},
        {"blackboard": [], "comment": "", "conditionRepository": 300, "conditionString": "global.sup_ready", "id": 304, "libraryName": "alica_expr", "name": "SupReady"}
      ]
    })json");
    writeTextFile(dir / "TagBeh.beh", R"json({
      "blackboard": [{"access": "input", "comment": "", "defaultValue": "", "id": 501, "key": "tag", "type": "std::string"}],
      "comment": "", "deferring": 0, "eventDriven": false, "frequency": 20, "id": 500, "implementationName": "TagBeh",
      "inheritBlackboard": false, "libraryName": "", "name": "TagBeh",
      "postCondition": null, "preCondition": null, "runtimeCondition": null, "variables": []
    })json");
    writeTextFile(dir / "SyncMaster.pml", R"json({
      "blackboard": [], "comment": "",
      "entryPoints": [{"comment": "", "id": 601, "isDynamic": false, "maxCardinality": 2147483647, "minCardinality": 0, "name": "", "plan": 600, "positionWeb": {"x": 0, "y": 0}, "state": 602, "successRequired": false, "task": "TaskRepository.tsk#104"}],
      "frequency": 0, "id": 600, "implementationName": "", "inheritBlackboard": false, "isInterface": false, "libraryName": "", "masterPlan": true, "name": "SyncMaster",
      "preCondition": null, "runtimeCondition": null,
      "states": [
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "SyncTeam.pml#400", "comment": "", "configuration": null, "id": 603, "keyMapping": {"input": [], "output": []}, "name": "Team"}], "entryPoint": 601, "id": 602, "inTransitions": [], "name": "Root", "outTransitions": [], "parentPlan": 600, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []}
      ],
      "synchronisations": [], "transitions": [], "utilityThreshold": 0.1, "variables": []
    })json");
    writeTextFile(dir / "SyncTeam.pml", R"json({
      "blackboard": [], "comment": "",
      "entryPoints": [
        {"comment": "", "id": 401, "isDynamic": false, "maxCardinality": 1, "minCardinality": 0, "name": "", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "state": 410, "successRequired": false, "task": "TaskRepository.tsk#101"},
        {"comment": "", "id": 402, "isDynamic": false, "maxCardinality": 1, "minCardinality": 0, "name": "", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "state": 413, "successRequired": false, "task": "TaskRepository.tsk#102"}
      ],
      "frequency": 0, "id": 400, "implementationName": "", "inheritBlackboard": false, "isInterface": false, "libraryName": "", "masterPlan": false, "name": "SyncTeam",
      "preCondition": null, "runtimeCondition": null,
      "states": [
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": 401, "id": 410, "inTransitions": [434], "name": "Idle", "outTransitions": [430], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": null, "id": 411, "inTransitions": [430], "name": "Prepare", "outTransitions": [431, 434], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "TagBeh.beh#500", "comment": "", "configuration": null, "id": 421, "keyMapping": {"input": [{"childKey": "tag", "parentKey": null, "value": "StrikerPass"}], "output": []}, "name": "W1"}], "entryPoint": null, "id": 412, "inTransitions": [431], "name": "Pass", "outTransitions": [], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [], "entryPoint": 402, "id": 413, "inTransitions": [], "name": "Open", "outTransitions": [432], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []},
        {"comment": "", "confAbstractPlanWrappers": [{"abstractPlan": "TagBeh.beh#500", "comment": "", "configuration": null, "id": 423, "keyMapping": {"input": [{"childKey": "tag", "parentKey": null, "value": "SupporterReceive"}], "output": []}, "name": "W2"}], "entryPoint": null, "id": 414, "inTransitions": [432], "name": "Receive", "outTransitions": [], "parentPlan": 400, "positionWeb": {"x": 0, "y": 0}, "type": "State", "variableBindings": []}
      ],
      "synchronisations": [
        {"comment": "", "failOnSyncTimeout": false, "id": 440, "name": "PassSync", "plan": 400, "positionWeb": {"x": 0, "y": 0}, "syncTimeout": 2000, "syncedTransitions": [431, 432], "talkTimeout": 50}
      ],
      "transitions": [
        {"comment": "", "condition": "ConditionRepository.cnd#301", "id": 430, "inState": 410, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 411, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 450, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null},
        {"comment": "", "condition": "ConditionRepository.cnd#303", "id": 431, "inState": 411, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 412, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 451, "name": "", "quantifiers": [], "variables": []}, "synchronisation": 440},
        {"comment": "", "condition": "ConditionRepository.cnd#304", "id": 432, "inState": 413, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 414, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 452, "name": "", "quantifiers": [], "variables": []}, "synchronisation": 440},
        {"comment": "", "condition": "ConditionRepository.cnd#302", "id": 434, "inState": 411, "keyMapping": {"input": [], "output": []}, "name": "", "outState": 410, "pointsWeb": [], "preCondition": {"comment": "", "conditionString": "", "enabled": true, "id": 454, "name": "", "quantifiers": [], "variables": []}, "synchronisation": null}
      ],
      "utilityThreshold": 0.1, "variables": []
    })json");

    class AbortWorld : public World, public BlackboardAwareWorld
    {
    public:
        std::string name() const override { return "abort_world"; }
        std::string rulesVersion() const override { return "1"; }
        void configure(const YAML::Node&, uint64_t) override {}
        std::any addAgent(const AgentSpec& spec) override { return spec.id; }
        void attachBlackboard(int64_t agentId, alica::Blackboard& bb) override { _bbs[agentId] = &bb; }
        void sense(alica::AlicaTime now) override
        {
            const int64_t tMs = now.inMilliseconds();
            // Window 1 [40ms, 120ms): striker enters Prepare and syncs with supporter, then aborts at 120ms.
            // Window 2 [360ms, 600ms): striker re-enters Prepare with striker_ready=true while sup_ready=false.
            const bool enterPrepare = (tMs >= 40 && tMs < 120) || tMs >= 360;
            const bool abortPrepare = (tMs >= 120 && tMs < 360);
            const bool strikerReady = (tMs >= 40 && tMs < 120) || tMs >= 360;
            const bool supReady = (tMs >= 40 && tMs < 120);
            for (auto& [id, bb] : _bbs) {
                alica::LockedBlackboardRW w(*bb);
                w.set("enter_prepare", enterPrepare);
                w.set("abort_prepare", abortPrepare);
                w.set("striker_ready", strikerReady);
                w.set("sup_ready", supReady);
            }
        }
        void step(alica::AlicaTime, alica::AlicaTime) override {}
        bool finished() const override { return false; }
        void writeHeader(JsonWriter&) const override {}
        void writeFrame(JsonWriter&) const override {}
        void writeResult(JsonWriter&) const override {}

    private:
        std::map<int64_t, alica::Blackboard*> _bbs;
    };

    std::vector<std::string> entered;
    class TagBeh : public alica::BasicBehaviour
    {
    public:
        TagBeh(alica::BehaviourContext& ctx, std::vector<std::string>& log)
                : alica::BasicBehaviour(ctx)
                , _log(log)
        {
        }
        void run() override {}
        void initialiseParameters() override { _log.push_back(alica::LockedBlackboardRO(*getBlackboard()).get<std::string>("tag")); }

    private:
        std::vector<std::string>& _log;
    };
    class TagCreator : public alica::IBehaviourCreator
    {
    public:
        explicit TagCreator(std::vector<std::string>& log)
                : _log(log)
        {
        }
        std::unique_ptr<alica::BasicBehaviour> createBehaviour(int64_t, alica::BehaviourContext& ctx) override { return std::make_unique<TagBeh>(ctx, _log); }

    private:
        std::vector<std::string>& _log;
    };
    class TagFactory : public DynamicTeamFactory
    {
    public:
        TagFactory(const TeamConfig& team, std::vector<std::string>& log)
                : DynamicTeamFactory(team)
                , _log(log)
        {
        }
        alica::AlicaCreators creators() override
        {
            alica::AlicaCreators c = DynamicTeamFactory::creators();
            return alica::AlicaCreators(std::move(c.conditionCreator), std::move(c.utilityCreator), std::move(c.constraintCreator),
                    std::make_unique<TagCreator>(_log), std::move(c.planCreator), std::move(c.transitionConditionCreator));
        }

    private:
        std::vector<std::string>& _log;
    };

    std::ostringstream yaml;
    yaml << "{world: {plugin: abort_world}, seed: 1, dt: 0.04, duration: 0.7, "
         << "engine: {Alica.EngineFrequency: 30}, "
         << "teams: [{name: Blue, plans: \"" << dir.string() << "\", masterPlan: SyncMaster, players: ["
         << "{name: striker, id: 1, local: {DefaultRole: Striker}},"
         << "{name: supporter, id: 2, local: {DefaultRole: Supporter}}]}]}";
    MatchConfig config = parseMatchConfig(YAML::Load(yaml.str()), dir.string());
    Match match(config, std::make_unique<AbortWorld>(), [&](const TeamConfig& team) { return std::make_unique<TagFactory>(team, entered); });
    runMatch(match, 0);

    // Neither agent should have transitioned into Pass/Receive solo.
    EXPECT_TRUE(entered.empty());
    fs::remove_all(dir);
}

} // namespace
} // namespace alica::sim
