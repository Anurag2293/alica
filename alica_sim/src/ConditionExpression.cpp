#include "alica_sim/ConditionExpression.h"
#include "alica_sim/Numeric.h"

#include <engine/BasicBehaviour.h>
#include <engine/RunningPlan.h>
#include <engine/blackboard/Blackboard.h>
#include <engine/model/AbstractPlan.h>
#include <engine/model/State.h>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <limits>
#include <locale>
#include <optional>
#include <sstream>
#include <utility>
#include <vector>

namespace alica::sim
{

namespace
{

constexpr size_t kMaxExpressionLength = 4096;
constexpr int kMaxAstDepth = 64;

enum class TokenKind
{
    End,
    Number,
    String,
    Ident,
    True,
    False,
    LParen,
    RParen,
    Comma,
    Dot,
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Bang,
    And,
    Or,
    Eq,
    Neq,
    Lt,
    Le,
    Gt,
    Ge,
};

struct Token
{
    TokenKind kind = TokenKind::End;
    std::string text;
    size_t pos = 0;
    bool isFloat = false;
};

bool isIdentStart(char c)
{
    return std::isalpha(static_cast<unsigned char>(c)) || c == '_';
}

bool isIdentChar(char c)
{
    return std::isalnum(static_cast<unsigned char>(c)) || c == '_';
}

std::vector<Token> tokenize(const std::string& src)
{
    if (src.size() > kMaxExpressionLength) {
        throw ExpressionError("expression exceeds maximum length of " + std::to_string(kMaxExpressionLength) + " characters");
    }

    std::vector<Token> tokens;
    size_t i = 0;
    const size_t n = src.size();

    while (i < n) {
        const char c = src[i];
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
            ++i;
            continue;
        }

        const size_t start = i;
        if (i + 1 < n) {
            const char next = src[i + 1];
            if (c == '&' && next == '&') {
                tokens.push_back({TokenKind::And, "&&", start, false});
                i += 2;
                continue;
            }
            if (c == '|' && next == '|') {
                tokens.push_back({TokenKind::Or, "||", start, false});
                i += 2;
                continue;
            }
            if (c == '=' && next == '=') {
                tokens.push_back({TokenKind::Eq, "==", start, false});
                i += 2;
                continue;
            }
            if (c == '!' && next == '=') {
                tokens.push_back({TokenKind::Neq, "!=", start, false});
                i += 2;
                continue;
            }
            if (c == '<' && next == '=') {
                tokens.push_back({TokenKind::Le, "<=", start, false});
                i += 2;
                continue;
            }
            if (c == '>' && next == '=') {
                tokens.push_back({TokenKind::Ge, ">=", start, false});
                i += 2;
                continue;
            }
        }

        switch (c) {
        case '(':
            tokens.push_back({TokenKind::LParen, "(", start, false});
            ++i;
            continue;
        case ')':
            tokens.push_back({TokenKind::RParen, ")", start, false});
            ++i;
            continue;
        case ',':
            tokens.push_back({TokenKind::Comma, ",", start, false});
            ++i;
            continue;
        case '+':
            tokens.push_back({TokenKind::Plus, "+", start, false});
            ++i;
            continue;
        case '-':
            tokens.push_back({TokenKind::Minus, "-", start, false});
            ++i;
            continue;
        case '*':
            tokens.push_back({TokenKind::Star, "*", start, false});
            ++i;
            continue;
        case '/':
            tokens.push_back({TokenKind::Slash, "/", start, false});
            ++i;
            continue;
        case '%':
            tokens.push_back({TokenKind::Percent, "%", start, false});
            ++i;
            continue;
        case '!':
            tokens.push_back({TokenKind::Bang, "!", start, false});
            ++i;
            continue;
        case '<':
            tokens.push_back({TokenKind::Lt, "<", start, false});
            ++i;
            continue;
        case '>':
            tokens.push_back({TokenKind::Gt, ">", start, false});
            ++i;
            continue;
        case '.':
            if (i + 1 >= n || !std::isdigit(static_cast<unsigned char>(src[i + 1]))) {
                tokens.push_back({TokenKind::Dot, ".", start, false});
                ++i;
                continue;
            }
            break;
        default:
            break;
        }

        if (std::isdigit(static_cast<unsigned char>(c)) || (c == '.' && i + 1 < n && std::isdigit(static_cast<unsigned char>(src[i + 1])))) {
            bool isFloat = false;
            while (i < n && std::isdigit(static_cast<unsigned char>(src[i]))) {
                ++i;
            }
            if (i < n && src[i] == '.') {
                isFloat = true;
                ++i;
                while (i < n && std::isdigit(static_cast<unsigned char>(src[i]))) {
                    ++i;
                }
            }
            if (i < n && (src[i] == 'e' || src[i] == 'E')) {
                isFloat = true;
                ++i;
                if (i < n && (src[i] == '+' || src[i] == '-')) {
                    ++i;
                }
                const size_t expStart = i;
                while (i < n && std::isdigit(static_cast<unsigned char>(src[i]))) {
                    ++i;
                }
                if (i == expStart) {
                    throw ExpressionError("malformed exponent at position " + std::to_string(start));
                }
            }
            if (i < n && (isIdentChar(src[i]) || src[i] == '.')) {
                throw ExpressionError("malformed number at position " + std::to_string(start));
            }
            tokens.push_back({TokenKind::Number, src.substr(start, i - start), start, isFloat});
            continue;
        }

        if (c == '"' || c == '\'') {
            const char quote = c;
            ++i;
            std::string value;
            bool closed = false;
            while (i < n) {
                if (src[i] == quote) {
                    ++i;
                    closed = true;
                    break;
                }
                if (src[i] == '\\') {
                    ++i;
                    if (i >= n) {
                        throw ExpressionError("unterminated escape sequence at position " + std::to_string(start));
                    }
                    switch (src[i]) {
                    case '\\':
                        value.push_back('\\');
                        break;
                    case '"':
                        value.push_back('"');
                        break;
                    case '\'':
                        value.push_back('\'');
                        break;
                    case 'n':
                        value.push_back('\n');
                        break;
                    case 't':
                        value.push_back('\t');
                        break;
                    case 'r':
                        value.push_back('\r');
                        break;
                    default:
                        throw ExpressionError(std::string("unknown escape '\\") + src[i] + "' at position " + std::to_string(i - 1));
                    }
                    ++i;
                } else {
                    value.push_back(src[i]);
                    ++i;
                }
            }
            if (!closed) {
                throw ExpressionError("unterminated string literal at position " + std::to_string(start));
            }
            tokens.push_back({TokenKind::String, std::move(value), start, false});
            continue;
        }

        if (isIdentStart(c)) {
            while (i < n && isIdentChar(src[i])) {
                ++i;
            }
            std::string ident = src.substr(start, i - start);
            if (ident == "true") {
                tokens.push_back({TokenKind::True, std::move(ident), start, false});
            } else if (ident == "false") {
                tokens.push_back({TokenKind::False, std::move(ident), start, false});
            } else {
                tokens.push_back({TokenKind::Ident, std::move(ident), start, false});
            }
            continue;
        }

        throw ExpressionError(std::string("unexpected character '") + c + "' at position " + std::to_string(start));
    }

    tokens.push_back({TokenKind::End, "", n, false});
    return tokens;
}

enum class BuiltinFn
{
    Abs,
    Sqrt,
    Min,
    Max,
    Hypot,
    Clamp,
    AnyChildSuccess,
    AllChildSuccess,
    AnyChildFailure,
    AllChildFailure,
    ChildSuccess,
    ChildFailure,
    StateTime,
    PlanTime,
    Has,
    HasGlobal,
};

struct BuiltinSpec
{
    const char* name;
    BuiltinFn fn;
    size_t arity;
};

const BuiltinSpec* lookupBuiltin(const std::string& name)
{
    static constexpr BuiltinSpec kBuiltins[] = {
            {"abs", BuiltinFn::Abs, 1},
            {"sqrt", BuiltinFn::Sqrt, 1},
            {"min", BuiltinFn::Min, 2},
            {"max", BuiltinFn::Max, 2},
            {"hypot", BuiltinFn::Hypot, 2},
            {"clamp", BuiltinFn::Clamp, 3},
            {"any_child_success", BuiltinFn::AnyChildSuccess, 0},
            {"all_child_success", BuiltinFn::AllChildSuccess, 0},
            {"any_child_failure", BuiltinFn::AnyChildFailure, 0},
            {"all_child_failure", BuiltinFn::AllChildFailure, 0},
            {"child_success", BuiltinFn::ChildSuccess, 1},
            {"child_failure", BuiltinFn::ChildFailure, 1},
            {"state_time", BuiltinFn::StateTime, 0},
            {"plan_time", BuiltinFn::PlanTime, 0},
            {"has", BuiltinFn::Has, 1},
            {"has_global", BuiltinFn::HasGlobal, 1},
    };
    for (const auto& spec : kBuiltins) {
        if (name == spec.name) {
            return &spec;
        }
    }
    return nullptr;
}

enum class NodeKind
{
    Literal,
    LocalKey,
    GlobalKey,
    UnaryNot,
    UnaryNeg,
    UnaryPos,
    Add,
    Sub,
    Mul,
    Div,
    Mod,
    Eq,
    Neq,
    Lt,
    Le,
    Gt,
    Ge,
    And,
    Or,
    Call,
};

double parseClassicDouble(const std::string& text, size_t pos)
{
    std::istringstream ss(text);
    ss.imbue(std::locale::classic());
    double v = 0.0;
    ss >> v;
    if (ss.fail() || !ss.eof() || !isFinite(v)) {
        throw ExpressionError("invalid floating-point literal '" + text + "' at position " + std::to_string(pos));
    }
    return v;
}

ExprValue parseNumberLiteral(const Token& tok)
{
    if (tok.isFloat) {
        return parseClassicDouble(tok.text, tok.pos);
    }
    uint64_t u = 0;
    bool overflow = false;
    for (char c : tok.text) {
        const uint64_t digit = static_cast<uint64_t>(c - '0');
        if (u > (std::numeric_limits<uint64_t>::max() - digit) / 10ULL) {
            overflow = true;
            break;
        }
        u = u * 10ULL + digit;
    }
    if (!overflow && u <= static_cast<uint64_t>(std::numeric_limits<int64_t>::max())) {
        return static_cast<int64_t>(u);
    }
    if (!overflow) {
        return u;
    }
    return parseClassicDouble(tok.text, tok.pos);
}

std::optional<double> asDouble(const ExprValue& v)
{
    if (const auto* d = std::get_if<double>(&v)) {
        return isFinite(*d) ? std::optional<double>(*d) : std::nullopt;
    }
    if (const auto* i = std::get_if<int64_t>(&v)) {
        return static_cast<double>(*i);
    }
    if (const auto* u = std::get_if<uint64_t>(&v)) {
        return static_cast<double>(*u);
    }
    return std::nullopt;
}

bool isNumeric(const ExprValue& v)
{
    return std::holds_alternative<int64_t>(v) || std::holds_alternative<uint64_t>(v) || std::holds_alternative<double>(v);
}

int compareIntUint(int64_t a, uint64_t b)
{
    if (a < 0) {
        return -1;
    }
    const uint64_t ua = static_cast<uint64_t>(a);
    return ua < b ? -1 : (ua > b ? 1 : 0);
}

uint64_t absInt64(int64_t v)
{
    if (v >= 0) {
        return static_cast<uint64_t>(v);
    }
    if (v == std::numeric_limits<int64_t>::min()) {
        return static_cast<uint64_t>(std::numeric_limits<int64_t>::max()) + 1ULL;
    }
    return static_cast<uint64_t>(-v);
}

std::optional<ExprValue> evalSignedIntArith(NodeKind op, int64_t a, int64_t b)
{
    int64_t res = 0;
    if (op == NodeKind::Add && !__builtin_add_overflow(a, b, &res)) {
        return ExprValue{res};
    }
    if (op == NodeKind::Sub && !__builtin_sub_overflow(a, b, &res)) {
        return ExprValue{res};
    }
    if (op == NodeKind::Mul && !__builtin_mul_overflow(a, b, &res)) {
        return ExprValue{res};
    }
    if (op == NodeKind::Mod) {
        if (b == 0) {
            return ExprValue{std::monostate{}};
        }
        if (a == std::numeric_limits<int64_t>::min() && b == -1) {
            return ExprValue{int64_t{0}};
        }
        return ExprValue{a % b};
    }
    return std::nullopt;
}

std::optional<ExprValue> evalUnsignedIntArith(NodeKind op, uint64_t a, uint64_t b)
{
    uint64_t res = 0;
    if (op == NodeKind::Add && !__builtin_add_overflow(a, b, &res)) {
        return ExprValue{res};
    }
    if (op == NodeKind::Sub) {
        if (a >= b) {
            return ExprValue{a - b};
        }
        const uint64_t diff = b - a;
        if (diff <= static_cast<uint64_t>(std::numeric_limits<int64_t>::max())) {
            return ExprValue{-static_cast<int64_t>(diff)};
        }
        if (diff == static_cast<uint64_t>(std::numeric_limits<int64_t>::max()) + 1ULL) {
            return ExprValue{std::numeric_limits<int64_t>::min()};
        }
        return std::nullopt;
    }
    if (op == NodeKind::Mul && !__builtin_mul_overflow(a, b, &res)) {
        return ExprValue{res};
    }
    if (op == NodeKind::Mod) {
        if (b == 0) {
            return ExprValue{std::monostate{}};
        }
        return ExprValue{a % b};
    }
    return std::nullopt;
}

std::optional<ExprValue> evalExactIntArith(NodeKind op, const ExprValue& lhs, const ExprValue& rhs)
{
    if (op == NodeKind::Div) {
        return std::nullopt;
    }
    const bool lhsInt = std::holds_alternative<int64_t>(lhs) || std::holds_alternative<uint64_t>(lhs);
    const bool rhsInt = std::holds_alternative<int64_t>(rhs) || std::holds_alternative<uint64_t>(rhs);
    if (!lhsInt || !rhsInt) {
        return std::nullopt;
    }
    if (std::holds_alternative<int64_t>(lhs) && std::holds_alternative<int64_t>(rhs)) {
        return evalSignedIntArith(op, std::get<int64_t>(lhs), std::get<int64_t>(rhs));
    }
    if (std::holds_alternative<uint64_t>(lhs) && std::holds_alternative<uint64_t>(rhs)) {
        return evalUnsignedIntArith(op, std::get<uint64_t>(lhs), std::get<uint64_t>(rhs));
    }

    // Mixed int64_t and uint64_t: keep exact integer arithmetic whenever representable in int64_t or uint64_t.
    const bool lhsUnsigned = std::holds_alternative<uint64_t>(lhs);
    const uint64_t u = lhsUnsigned ? std::get<uint64_t>(lhs) : std::get<uint64_t>(rhs);
    const int64_t s = lhsUnsigned ? std::get<int64_t>(rhs) : std::get<int64_t>(lhs);
    if (s >= 0) {
        const uint64_t us = static_cast<uint64_t>(s);
        return lhsUnsigned ? evalUnsignedIntArith(op, u, us) : evalUnsignedIntArith(op, us, u);
    }
    if (u <= static_cast<uint64_t>(std::numeric_limits<int64_t>::max())) {
        const int64_t iu = static_cast<int64_t>(u);
        return lhsUnsigned ? evalSignedIntArith(op, iu, s) : evalSignedIntArith(op, s, iu);
    }

    // Here s < 0 and u > INT64_MAX.
    const uint64_t absS = absInt64(s);
    if (op == NodeKind::Add) {
        // u + s == u - |s| >= 0 because u >= INT64_MAX + 1 >= |s|.
        return ExprValue{u - absS};
    }
    if (op == NodeKind::Sub) {
        if (lhsUnsigned) {
            // u - s == u + |s|
            uint64_t res = 0;
            if (!__builtin_add_overflow(u, absS, &res)) {
                return ExprValue{res};
            }
            return std::nullopt;
        }
        // s - u < -INT64_MAX - 1: cannot fit in int64_t.
        return std::nullopt;
    }
    if (op == NodeKind::Mul) {
        // |s| >= 1 and u >= INT64_MAX + 1: only fits in int64_t when s == -1 and u == INT64_MAX + 1.
        if (s == -1 && u == static_cast<uint64_t>(std::numeric_limits<int64_t>::max()) + 1ULL) {
            return ExprValue{std::numeric_limits<int64_t>::min()};
        }
        return std::nullopt;
    }
    if (op == NodeKind::Mod) {
        if (lhsUnsigned) {
            // u % s (with s < 0): remainder has sign of positive dividend u.
            return ExprValue{u % absS};
        }
        // s % u (with s < 0, u >= |s|): 0 if u == |s|, else s.
        return ExprValue{u == absS ? int64_t{0} : s};
    }
    return std::nullopt;
}

ExprValue evalComparison(NodeKind op, const ExprValue& lhs, const ExprValue& rhs)
{
    if (std::holds_alternative<std::monostate>(lhs) || std::holds_alternative<std::monostate>(rhs)) {
        return std::monostate{};
    }

    if (isNumeric(lhs) && isNumeric(rhs)) {
        if (std::holds_alternative<int64_t>(lhs) && std::holds_alternative<int64_t>(rhs)) {
            const int64_t a = std::get<int64_t>(lhs);
            const int64_t b = std::get<int64_t>(rhs);
            switch (op) {
            case NodeKind::Eq:
                return a == b;
            case NodeKind::Neq:
                return a != b;
            case NodeKind::Lt:
                return a < b;
            case NodeKind::Le:
                return a <= b;
            case NodeKind::Gt:
                return a > b;
            case NodeKind::Ge:
                return a >= b;
            default:
                return std::monostate{};
            }
        }
        if (std::holds_alternative<uint64_t>(lhs) && std::holds_alternative<uint64_t>(rhs)) {
            const uint64_t a = std::get<uint64_t>(lhs);
            const uint64_t b = std::get<uint64_t>(rhs);
            switch (op) {
            case NodeKind::Eq:
                return a == b;
            case NodeKind::Neq:
                return a != b;
            case NodeKind::Lt:
                return a < b;
            case NodeKind::Le:
                return a <= b;
            case NodeKind::Gt:
                return a > b;
            case NodeKind::Ge:
                return a >= b;
            default:
                return std::monostate{};
            }
        }
        if (std::holds_alternative<int64_t>(lhs) && std::holds_alternative<uint64_t>(rhs)) {
            const int cmp = compareIntUint(std::get<int64_t>(lhs), std::get<uint64_t>(rhs));
            switch (op) {
            case NodeKind::Eq:
                return cmp == 0;
            case NodeKind::Neq:
                return cmp != 0;
            case NodeKind::Lt:
                return cmp < 0;
            case NodeKind::Le:
                return cmp <= 0;
            case NodeKind::Gt:
                return cmp > 0;
            case NodeKind::Ge:
                return cmp >= 0;
            default:
                return std::monostate{};
            }
        }
        if (std::holds_alternative<uint64_t>(lhs) && std::holds_alternative<int64_t>(rhs)) {
            const int cmp = -compareIntUint(std::get<int64_t>(rhs), std::get<uint64_t>(lhs));
            switch (op) {
            case NodeKind::Eq:
                return cmp == 0;
            case NodeKind::Neq:
                return cmp != 0;
            case NodeKind::Lt:
                return cmp < 0;
            case NodeKind::Le:
                return cmp <= 0;
            case NodeKind::Gt:
                return cmp > 0;
            case NodeKind::Ge:
                return cmp >= 0;
            default:
                return std::monostate{};
            }
        }
        const auto a = asDouble(lhs);
        const auto b = asDouble(rhs);
        if (!a || !b) {
            return std::monostate{};
        }
        switch (op) {
        case NodeKind::Eq:
            return *a == *b;
        case NodeKind::Neq:
            return *a != *b;
        case NodeKind::Lt:
            return *a < *b;
        case NodeKind::Le:
            return *a <= *b;
        case NodeKind::Gt:
            return *a > *b;
        case NodeKind::Ge:
            return *a >= *b;
        default:
            return std::monostate{};
        }
    }

    if (std::holds_alternative<bool>(lhs) && std::holds_alternative<bool>(rhs)) {
        const bool a = std::get<bool>(lhs);
        const bool b = std::get<bool>(rhs);
        if (op == NodeKind::Eq) {
            return a == b;
        }
        if (op == NodeKind::Neq) {
            return a != b;
        }
        return std::monostate{};
    }

    if (std::holds_alternative<std::string>(lhs) && std::holds_alternative<std::string>(rhs)) {
        const std::string& a = std::get<std::string>(lhs);
        const std::string& b = std::get<std::string>(rhs);
        switch (op) {
        case NodeKind::Eq:
            return a == b;
        case NodeKind::Neq:
            return a != b;
        case NodeKind::Lt:
            return a < b;
        case NodeKind::Le:
            return a <= b;
        case NodeKind::Gt:
            return a > b;
        case NodeKind::Ge:
            return a >= b;
        default:
            return std::monostate{};
        }
    }

    return std::monostate{};
}

ExprValue fromScalar(const std::optional<alica::BlackboardScalar>& scalar)
{
    if (!scalar) {
        return std::monostate{};
    }
    return std::visit([](const auto& val) -> ExprValue { return val; }, *scalar);
}

bool isChildSuccess(const alica::RunningPlan* child)
{
    if (!child) {
        return false;
    }
    if (child->isBehaviour()) {
        return child->getStatus() == alica::PlanStatus::Success;
    }
    return child->getActiveState() != nullptr && child->getActiveState()->isSuccessState();
}

bool isChildFailure(const alica::RunningPlan* child)
{
    if (!child) {
        return false;
    }
    if (child->isBehaviour()) {
        return child->getStatus() == alica::PlanStatus::Failed;
    }
    return child->getStatus() == alica::PlanStatus::Failed || (child->getActiveState() != nullptr && child->getActiveState()->isFailureState());
}

std::string childPlanName(const alica::RunningPlan* child)
{
    if (!child) {
        return {};
    }
    if (child->isBehaviour()) {
        return child->getBasicBehaviour() ? child->getBasicBehaviour()->getName() : std::string{};
    }
    return child->getActivePlan() ? child->getActivePlan()->getName() : std::string{};
}

} // namespace

struct ConditionExpression::Node
{
    NodeKind kind = NodeKind::Literal;
    ExprValue literal;
    std::string key;
    BuiltinFn fn = BuiltinFn::Abs;
    std::vector<std::shared_ptr<const Node>> args;
};

namespace
{

using NodePtr = std::shared_ptr<const ConditionExpression::Node>;

class Parser
{
public:
    explicit Parser(std::vector<Token> tokens)
            : _tokens(std::move(tokens))
    {
    }

    NodePtr parseRoot()
    {
        if (peek().kind == TokenKind::End) {
            throw ExpressionError("empty condition expression");
        }
        NodePtr expr = parseOr(0);
        if (peek().kind != TokenKind::End) {
            throw ExpressionError("unexpected token '" + peek().text + "' at position " + std::to_string(peek().pos));
        }
        return expr;
    }

    std::set<std::string> localKeys;
    std::set<std::string> globalKeys;

private:
    const Token& peek() const { return _tokens[_pos]; }
    const Token& advance() { return _tokens[_pos++]; }

    void checkDepth(int depth, size_t pos) const
    {
        if (depth > kMaxAstDepth) {
            throw ExpressionError("expression nesting exceeds maximum depth of " + std::to_string(kMaxAstDepth) + " at position " + std::to_string(pos));
        }
    }

    NodePtr makeBinary(NodeKind kind, NodePtr lhs, NodePtr rhs)
    {
        auto n = std::make_shared<ConditionExpression::Node>();
        n->kind = kind;
        n->args = {std::move(lhs), std::move(rhs)};
        return n;
    }

    NodePtr parseOr(int depth)
    {
        checkDepth(depth, peek().pos);
        NodePtr lhs = parseAnd(depth + 1);
        while (peek().kind == TokenKind::Or) {
            advance();
            lhs = makeBinary(NodeKind::Or, std::move(lhs), parseAnd(depth + 1));
        }
        return lhs;
    }

    NodePtr parseAnd(int depth)
    {
        checkDepth(depth, peek().pos);
        NodePtr lhs = parseComparison(depth + 1);
        while (peek().kind == TokenKind::And) {
            advance();
            lhs = makeBinary(NodeKind::And, std::move(lhs), parseComparison(depth + 1));
        }
        return lhs;
    }

    NodePtr parseComparison(int depth)
    {
        checkDepth(depth, peek().pos);
        NodePtr lhs = parseAdd(depth + 1);
        NodeKind op = NodeKind::Literal;
        switch (peek().kind) {
        case TokenKind::Eq:
            op = NodeKind::Eq;
            break;
        case TokenKind::Neq:
            op = NodeKind::Neq;
            break;
        case TokenKind::Lt:
            op = NodeKind::Lt;
            break;
        case TokenKind::Le:
            op = NodeKind::Le;
            break;
        case TokenKind::Gt:
            op = NodeKind::Gt;
            break;
        case TokenKind::Ge:
            op = NodeKind::Ge;
            break;
        default:
            return lhs;
        }
        advance();
        NodePtr rhs = parseAdd(depth + 1);
        return makeBinary(op, std::move(lhs), std::move(rhs));
    }

    NodePtr parseAdd(int depth)
    {
        checkDepth(depth, peek().pos);
        NodePtr lhs = parseMul(depth + 1);
        while (peek().kind == TokenKind::Plus || peek().kind == TokenKind::Minus) {
            const NodeKind op = advance().kind == TokenKind::Plus ? NodeKind::Add : NodeKind::Sub;
            lhs = makeBinary(op, std::move(lhs), parseMul(depth + 1));
        }
        return lhs;
    }

    NodePtr parseMul(int depth)
    {
        checkDepth(depth, peek().pos);
        NodePtr lhs = parseUnary(depth + 1);
        while (peek().kind == TokenKind::Star || peek().kind == TokenKind::Slash || peek().kind == TokenKind::Percent) {
            const TokenKind tk = advance().kind;
            const NodeKind op = tk == TokenKind::Star ? NodeKind::Mul : (tk == TokenKind::Slash ? NodeKind::Div : NodeKind::Mod);
            lhs = makeBinary(op, std::move(lhs), parseUnary(depth + 1));
        }
        return lhs;
    }

    NodePtr parseUnary(int depth)
    {
        checkDepth(depth, peek().pos);
        if (peek().kind == TokenKind::Bang || peek().kind == TokenKind::Minus || peek().kind == TokenKind::Plus) {
            const Token opTok = advance();
            NodePtr operand = parseUnary(depth + 1);
            if (opTok.kind == TokenKind::Minus && operand->kind == NodeKind::Literal) {
                if (const auto* u = std::get_if<uint64_t>(&operand->literal); u && *u == static_cast<uint64_t>(std::numeric_limits<int64_t>::max()) + 1ULL) {
                    auto folded = std::make_shared<ConditionExpression::Node>();
                    folded->kind = NodeKind::Literal;
                    folded->literal = std::numeric_limits<int64_t>::min();
                    return folded;
                }
            }
            auto n = std::make_shared<ConditionExpression::Node>();
            n->kind = opTok.kind == TokenKind::Bang ? NodeKind::UnaryNot : (opTok.kind == TokenKind::Minus ? NodeKind::UnaryNeg : NodeKind::UnaryPos);
            n->args = {std::move(operand)};
            return n;
        }
        return parsePrimary(depth + 1);
    }

    NodePtr parsePrimary(int depth)
    {
        checkDepth(depth, peek().pos);
        const Token& tok = peek();

        if (tok.kind == TokenKind::True || tok.kind == TokenKind::False) {
            advance();
            auto n = std::make_shared<ConditionExpression::Node>();
            n->kind = NodeKind::Literal;
            n->literal = (tok.kind == TokenKind::True);
            return n;
        }

        if (tok.kind == TokenKind::Number) {
            const Token num = advance();
            auto n = std::make_shared<ConditionExpression::Node>();
            n->kind = NodeKind::Literal;
            n->literal = parseNumberLiteral(num);
            return n;
        }

        if (tok.kind == TokenKind::String) {
            const Token str = advance();
            auto n = std::make_shared<ConditionExpression::Node>();
            n->kind = NodeKind::Literal;
            n->literal = str.text;
            return n;
        }

        if (tok.kind == TokenKind::LParen) {
            const size_t openPos = advance().pos;
            NodePtr inner = parseOr(depth + 1);
            if (peek().kind != TokenKind::RParen) {
                throw ExpressionError("missing closing ')' for '(' at position " + std::to_string(openPos));
            }
            advance();
            return inner;
        }

        if (tok.kind == TokenKind::Ident) {
            const Token ident = advance();
            if (peek().kind == TokenKind::LParen) {
                return parseCall(ident, depth + 1);
            }
            if (peek().kind == TokenKind::Dot) {
                advance();
                if (peek().kind != TokenKind::Ident) {
                    throw ExpressionError("expected key name after '" + ident.text + ".' at position " + std::to_string(peek().pos));
                }
                const Token field = advance();
                if (peek().kind == TokenKind::Dot) {
                    throw ExpressionError("nested property access is not supported at position " + std::to_string(peek().pos));
                }
                if (ident.text == "global") {
                    auto n = std::make_shared<ConditionExpression::Node>();
                    n->kind = NodeKind::GlobalKey;
                    n->key = field.text;
                    globalKeys.insert(field.text);
                    return n;
                }
                if (ident.text == "local") {
                    auto n = std::make_shared<ConditionExpression::Node>();
                    n->kind = NodeKind::LocalKey;
                    n->key = field.text;
                    localKeys.insert(field.text);
                    return n;
                }
                throw ExpressionError("unknown namespace '" + ident.text + "' at position " + std::to_string(ident.pos) + " (use 'global.' or 'local.')");
            }
            if (ident.text == "global" || ident.text == "local") {
                throw ExpressionError("'" + ident.text + "' must be followed by '.<key>' at position " + std::to_string(ident.pos));
            }
            auto n = std::make_shared<ConditionExpression::Node>();
            n->kind = NodeKind::LocalKey;
            n->key = ident.text;
            localKeys.insert(ident.text);
            return n;
        }

        throw ExpressionError("expected expression at position " + std::to_string(tok.pos));
    }

    NodePtr parseCall(const Token& ident, int depth)
    {
        const BuiltinSpec* spec = lookupBuiltin(ident.text);
        if (!spec) {
            throw ExpressionError("unknown function '" + ident.text + "' at position " + std::to_string(ident.pos));
        }
        const size_t openPos = advance().pos; // consume '('
        std::vector<NodePtr> args;
        if (peek().kind != TokenKind::RParen) {
            while (true) {
                args.push_back(parseOr(depth + 1));
                if (peek().kind == TokenKind::Comma) {
                    advance();
                    continue;
                }
                break;
            }
        }
        if (peek().kind != TokenKind::RParen) {
            throw ExpressionError("missing closing ')' for call '" + ident.text + "' at position " + std::to_string(openPos));
        }
        advance();
        if (args.size() != spec->arity) {
            throw ExpressionError("function '" + ident.text + "' expects " + std::to_string(spec->arity) + " argument(s), got " + std::to_string(args.size()) +
                                  " at position " + std::to_string(ident.pos));
        }
        if (spec->fn == BuiltinFn::Has && args[0]->kind == NodeKind::Literal && std::holds_alternative<std::string>(args[0]->literal)) {
            // Note: has("k") explicitly probes presence, so do not require k to be present,
            // though callers/checkers may inspect it separately if desired.
        }
        auto n = std::make_shared<ConditionExpression::Node>();
        n->kind = NodeKind::Call;
        n->fn = spec->fn;
        n->args = std::move(args);
        return n;
    }

    std::vector<Token> _tokens;
    size_t _pos = 0;
};

ExprValue evalNode(const ConditionExpression::Node& node, const alica::Blackboard* localBb, const alica::RunningPlan* rp, const alica::Blackboard* globalBb)
{
    switch (node.kind) {
    case NodeKind::Literal:
        return node.literal;
    case NodeKind::LocalKey:
        if (!localBb) {
            return std::monostate{};
        }
        return fromScalar(alica::LockedBlackboardRO(*localBb).tryGetScalar(node.key));
    case NodeKind::GlobalKey:
        if (!globalBb) {
            return std::monostate{};
        }
        return fromScalar(alica::LockedBlackboardRO(*globalBb).tryGetScalar(node.key));
    case NodeKind::UnaryNot: {
        const ExprValue v = evalNode(*node.args[0], localBb, rp, globalBb);
        if (const auto* b = std::get_if<bool>(&v)) {
            return !(*b);
        }
        return std::monostate{};
    }
    case NodeKind::UnaryNeg: {
        const ExprValue v = evalNode(*node.args[0], localBb, rp, globalBb);
        if (const auto* i = std::get_if<int64_t>(&v)) {
            if (*i == std::numeric_limits<int64_t>::min()) {
                return -static_cast<double>(*i);
            }
            return -(*i);
        }
        if (const auto d = asDouble(v)) {
            const double res = -(*d);
            return isFinite(res) ? ExprValue{res} : ExprValue{std::monostate{}};
        }
        return std::monostate{};
    }
    case NodeKind::UnaryPos: {
        const ExprValue v = evalNode(*node.args[0], localBb, rp, globalBb);
        if (isNumeric(v)) {
            if (const auto* d = std::get_if<double>(&v); d && !isFinite(*d)) {
                return std::monostate{};
            }
            return v;
        }
        return std::monostate{};
    }
    case NodeKind::And: {
        const ExprValue lhs = evalNode(*node.args[0], localBb, rp, globalBb);
        if (const auto* lb = std::get_if<bool>(&lhs)) {
            if (!(*lb)) {
                return false;
            }
            const ExprValue rhs = evalNode(*node.args[1], localBb, rp, globalBb);
            if (const auto* rb = std::get_if<bool>(&rhs)) {
                return *rb;
            }
            return std::monostate{};
        }
        if (std::holds_alternative<std::monostate>(lhs)) {
            const ExprValue rhs = evalNode(*node.args[1], localBb, rp, globalBb);
            if (const auto* rb = std::get_if<bool>(&rhs); rb && !(*rb)) {
                return false;
            }
        }
        return std::monostate{};
    }
    case NodeKind::Or: {
        const ExprValue lhs = evalNode(*node.args[0], localBb, rp, globalBb);
        if (const auto* lb = std::get_if<bool>(&lhs)) {
            if (*lb) {
                return true;
            }
            const ExprValue rhs = evalNode(*node.args[1], localBb, rp, globalBb);
            if (const auto* rb = std::get_if<bool>(&rhs)) {
                return *rb;
            }
            return std::monostate{};
        }
        if (std::holds_alternative<std::monostate>(lhs)) {
            const ExprValue rhs = evalNode(*node.args[1], localBb, rp, globalBb);
            if (const auto* rb = std::get_if<bool>(&rhs); rb && *rb) {
                return true;
            }
        }
        return std::monostate{};
    }
    case NodeKind::Add:
    case NodeKind::Sub:
    case NodeKind::Mul:
    case NodeKind::Div:
    case NodeKind::Mod: {
        const ExprValue lhs = evalNode(*node.args[0], localBb, rp, globalBb);
        const ExprValue rhs = evalNode(*node.args[1], localBb, rp, globalBb);
        if (const auto exact = evalExactIntArith(node.kind, lhs, rhs)) {
            return *exact;
        }
        const auto a = asDouble(lhs);
        const auto b = asDouble(rhs);
        if (!a || !b) {
            return std::monostate{};
        }
        double res = 0.0;
        switch (node.kind) {
        case NodeKind::Add:
            res = *a + *b;
            break;
        case NodeKind::Sub:
            res = *a - *b;
            break;
        case NodeKind::Mul:
            res = *a * *b;
            break;
        case NodeKind::Div:
            if (*b == 0.0) {
                return std::monostate{};
            }
            res = *a / *b;
            break;
        case NodeKind::Mod:
            if (*b == 0.0) {
                return std::monostate{};
            }
            res = std::fmod(*a, *b);
            break;
        default:
            return std::monostate{};
        }
        return isFinite(res) ? ExprValue{res} : ExprValue{std::monostate{}};
    }
    case NodeKind::Eq:
    case NodeKind::Neq:
    case NodeKind::Lt:
    case NodeKind::Le:
    case NodeKind::Gt:
    case NodeKind::Ge:
        return evalComparison(node.kind, evalNode(*node.args[0], localBb, rp, globalBb), evalNode(*node.args[1], localBb, rp, globalBb));
    case NodeKind::Call: {
        switch (node.fn) {
        case BuiltinFn::Abs: {
            const auto a = asDouble(evalNode(*node.args[0], localBb, rp, globalBb));
            return a ? ExprValue{std::abs(*a)} : ExprValue{std::monostate{}};
        }
        case BuiltinFn::Sqrt: {
            const auto a = asDouble(evalNode(*node.args[0], localBb, rp, globalBb));
            if (!a || *a < 0.0) {
                return std::monostate{};
            }
            const double res = std::sqrt(*a);
            return isFinite(res) ? ExprValue{res} : ExprValue{std::monostate{}};
        }
        case BuiltinFn::Min: {
            const auto a = asDouble(evalNode(*node.args[0], localBb, rp, globalBb));
            const auto b = asDouble(evalNode(*node.args[1], localBb, rp, globalBb));
            return (a && b) ? ExprValue{std::min(*a, *b)} : ExprValue{std::monostate{}};
        }
        case BuiltinFn::Max: {
            const auto a = asDouble(evalNode(*node.args[0], localBb, rp, globalBb));
            const auto b = asDouble(evalNode(*node.args[1], localBb, rp, globalBb));
            return (a && b) ? ExprValue{std::max(*a, *b)} : ExprValue{std::monostate{}};
        }
        case BuiltinFn::Hypot: {
            const auto a = asDouble(evalNode(*node.args[0], localBb, rp, globalBb));
            const auto b = asDouble(evalNode(*node.args[1], localBb, rp, globalBb));
            if (!a || !b) {
                return std::monostate{};
            }
            const double res = std::hypot(*a, *b);
            return isFinite(res) ? ExprValue{res} : ExprValue{std::monostate{}};
        }
        case BuiltinFn::Clamp: {
            const auto x = asDouble(evalNode(*node.args[0], localBb, rp, globalBb));
            const auto lo = asDouble(evalNode(*node.args[1], localBb, rp, globalBb));
            const auto hi = asDouble(evalNode(*node.args[2], localBb, rp, globalBb));
            if (!x || !lo || !hi || *lo > *hi) {
                return std::monostate{};
            }
            return std::clamp(*x, *lo, *hi);
        }
        case BuiltinFn::AnyChildSuccess: {
            if (!rp) {
                return false;
            }
            for (const alica::RunningPlan* child : rp->getChildren()) {
                if (isChildSuccess(child)) {
                    return true;
                }
            }
            return false;
        }
        case BuiltinFn::AllChildSuccess: {
            if (!rp) {
                return false;
            }
            for (const alica::RunningPlan* child : rp->getChildren()) {
                if (!isChildSuccess(child)) {
                    return false;
                }
            }
            if (rp->getActiveTriple().state) {
                return rp->getChildren().size() >= rp->getActiveTriple().state->getConfAbstractPlanWrappers().size();
            }
            return true;
        }
        case BuiltinFn::AnyChildFailure: {
            if (!rp) {
                return false;
            }
            for (const alica::RunningPlan* child : rp->getChildren()) {
                if (isChildFailure(child)) {
                    return true;
                }
            }
            return false;
        }
        case BuiltinFn::AllChildFailure: {
            if (!rp) {
                return false;
            }
            for (const alica::RunningPlan* child : rp->getChildren()) {
                if (!isChildFailure(child)) {
                    return false;
                }
            }
            if (rp->getActiveTriple().state) {
                return rp->getChildren().size() >= rp->getActiveTriple().state->getConfAbstractPlanWrappers().size();
            }
            return true;
        }
        case BuiltinFn::ChildSuccess: {
            const ExprValue arg = evalNode(*node.args[0], localBb, rp, globalBb);
            const auto* name = std::get_if<std::string>(&arg);
            if (!name) {
                return std::monostate{};
            }
            if (!rp) {
                return false;
            }
            for (const alica::RunningPlan* child : rp->getChildren()) {
                if (childPlanName(child) == *name) {
                    return isChildSuccess(child);
                }
            }
            return false;
        }
        case BuiltinFn::ChildFailure: {
            const ExprValue arg = evalNode(*node.args[0], localBb, rp, globalBb);
            const auto* name = std::get_if<std::string>(&arg);
            if (!name) {
                return std::monostate{};
            }
            if (!rp) {
                return false;
            }
            for (const alica::RunningPlan* child : rp->getChildren()) {
                if (childPlanName(child) == *name) {
                    return isChildFailure(child);
                }
            }
            return false;
        }
        case BuiltinFn::StateTime: {
            if (!rp || !rp->getActiveState()) {
                return 0.0;
            }
            const alica::AlicaTime diff = rp->getAlicaClock().now() - rp->getStateStartTime();
            return std::max(0.0, static_cast<double>(diff.inNanoseconds()) * 1e-9);
        }
        case BuiltinFn::PlanTime: {
            if (!rp || !rp->isActive()) {
                return 0.0;
            }
            const alica::AlicaTime diff = rp->getAlicaClock().now() - rp->getPlanStartTime();
            return std::max(0.0, static_cast<double>(diff.inNanoseconds()) * 1e-9);
        }
        case BuiltinFn::Has: {
            const ExprValue arg = evalNode(*node.args[0], localBb, rp, globalBb);
            const auto* key = std::get_if<std::string>(&arg);
            if (!key) {
                return std::monostate{};
            }
            return localBb != nullptr && alica::LockedBlackboardRO(*localBb).hasValue(*key);
        }
        case BuiltinFn::HasGlobal: {
            const ExprValue arg = evalNode(*node.args[0], localBb, rp, globalBb);
            const auto* key = std::get_if<std::string>(&arg);
            if (!key) {
                return std::monostate{};
            }
            return globalBb != nullptr && alica::LockedBlackboardRO(*globalBb).hasValue(*key);
        }
        }
    }
    }
    return std::monostate{};
}

} // namespace

ConditionExpression::ConditionExpression(
        std::string source, std::shared_ptr<const Node> root, std::set<std::string> localKeys, std::set<std::string> globalKeys)
        : _source(std::move(source))
        , _root(std::move(root))
        , _localKeys(std::move(localKeys))
        , _globalKeys(std::move(globalKeys))
{
}

ConditionExpression ConditionExpression::parse(const std::string& source)
{
    Parser parser(tokenize(source));
    NodePtr root = parser.parseRoot();
    return ConditionExpression(source, std::move(root), std::move(parser.localKeys), std::move(parser.globalKeys));
}

ExprValue ConditionExpression::evaluateValue(const alica::Blackboard* localBb, const alica::RunningPlan* rp, const alica::Blackboard* globalBb) const
{
    if (!_root) {
        return std::monostate{};
    }
    return evalNode(*_root, localBb, rp, globalBb);
}

bool ConditionExpression::evaluate(const alica::Blackboard* localBb, const alica::RunningPlan* rp, const alica::Blackboard* globalBb) const
{
    const ExprValue v = evaluateValue(localBb, rp, globalBb);
    const auto* b = std::get_if<bool>(&v);
    return b != nullptr && *b;
}

} // namespace alica::sim
