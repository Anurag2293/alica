#pragma once

#include <cstdint>
#include <memory>
#include <set>
#include <stdexcept>
#include <string>
#include <variant>

namespace alica
{
class Blackboard;
class RunningPlan;
} // namespace alica

namespace alica::sim
{

inline constexpr const char* kExpressionLibrary = "alica_expr";

using ExprValue = std::variant<std::monostate, bool, int64_t, uint64_t, double, std::string>;

struct ExpressionError : std::runtime_error
{
    using std::runtime_error::runtime_error;
};

class ConditionExpression
{
public:
    static ConditionExpression parse(const std::string& source);

    bool evaluate(const alica::Blackboard* localBb, const alica::RunningPlan* rp, const alica::Blackboard* globalBb) const;
    ExprValue evaluateValue(const alica::Blackboard* localBb, const alica::RunningPlan* rp, const alica::Blackboard* globalBb) const;

    const std::string& source() const { return _source; }
    const std::set<std::string>& localKeys() const { return _localKeys; }
    const std::set<std::string>& globalKeys() const { return _globalKeys; }

    struct Node;

private:
    ConditionExpression(std::string source, std::shared_ptr<const Node> root, std::set<std::string> localKeys, std::set<std::string> globalKeys);

    std::string _source;
    std::shared_ptr<const Node> _root;
    std::set<std::string> _localKeys;
    std::set<std::string> _globalKeys;
};

} // namespace alica::sim
