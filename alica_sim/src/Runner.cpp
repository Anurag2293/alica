#include "alica_sim/Runner.h"
#include "alica_sim/ConditionExpression.h"
#include "alica_sim/PlanFiles.h"

#include <DynamicBehaviourCreator.h>
#include <DynamicConditionCreator.h>
#include <DynamicConstraintCreator.h>
#include <DynamicLoadingUtils.h>
#include <DynamicPlanCreator.h>
#include <DynamicTransitionConditionCreator.h>
#include <DynamicUtilityFunctionCreator.h>
#include <engine/BasicBehaviour.h>
#include <engine/BasicCondition.h>
#include <engine/BasicConstraint.h>
#include <engine/BasicPlan.h>
#include <engine/BasicUtilityFunction.h>
#include <engine/RunningPlan.h>
#include <engine/model/Plan.h>
#include <engine/model/Transition.h>

#include <dlfcn.h>

#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <optional>
#include <stdexcept>
#include <thread>

namespace alica::sim
{

namespace
{

namespace fs = std::filesystem;

std::string join(const std::vector<std::string>& parts, char sep)
{
    std::string out;
    for (const std::string& p : parts) {
        if (!out.empty()) {
            out += sep;
        }
        out += p;
    }
    return out;
}

class ScopedLibraryPath
{
public:
    explicit ScopedLibraryPath(const std::string& value)
    {
        const char* old = std::getenv("LD_LIBRARY_PATH");
        if (old) {
            _old = old;
        }
        setenv("LD_LIBRARY_PATH", value.c_str(), 1);
    }
    ~ScopedLibraryPath()
    {
        if (_old) {
            setenv("LD_LIBRARY_PATH", _old->c_str(), 1);
        } else {
            unsetenv("LD_LIBRARY_PATH");
        }
    }

private:
    std::optional<std::string> _old;
};

class ExpressionBasicCondition : public alica::BasicCondition
{
public:
    explicit ExpressionBasicCondition(ConditionExpression expr)
            : _expr(std::move(expr))
    {
    }

    bool evaluate(std::shared_ptr<alica::RunningPlan> rp, const alica::Blackboard* globalBlackboard) override
    {
        const alica::Blackboard* localBb = nullptr;
        if (rp && !rp->isBehaviour() && rp->getBasicPlan()) {
            localBb = rp->getBasicPlan()->getBlackboard().get();
        }
        return _expr.evaluate(localBb, rp.get(), globalBlackboard);
    }

private:
    ConditionExpression _expr;
};

class SimConditionCreator : public alica::IConditionCreator
{
public:
    explicit SimConditionCreator(std::string libraryPath)
            : _libraryPath(std::move(libraryPath))
    {
    }

    std::shared_ptr<alica::BasicCondition> createConditions(int64_t conditionConfId, alica::ConditionContext& context) override
    {
        if (context.libraryName == kExpressionLibrary) {
            return std::make_shared<ExpressionBasicCondition>(ConditionExpression::parse(context.conditionString));
        }
        if (!_dynamic) {
            ScopedLibraryPath scope(_libraryPath);
            _dynamic = std::make_unique<alica::DynamicConditionCreator>();
        }
        return _dynamic->createConditions(conditionConfId, context);
    }

private:
    std::string _libraryPath;
    std::unique_ptr<alica::DynamicConditionCreator> _dynamic;
};

class SimTransitionConditionCreator : public alica::ITransitionConditionCreator
{
public:
    explicit SimTransitionConditionCreator(std::string libraryPath)
            : _libraryPath(std::move(libraryPath))
    {
    }

    alica::TransitionConditionCallback createConditions(int64_t conditionId, alica::TransitionConditionContext& context) override
    {
        if (context.libraryName == kExpressionLibrary) {
            auto expr = std::make_shared<ConditionExpression>(ConditionExpression::parse(context.conditionString));
            return [expr = std::move(expr)](const alica::Blackboard* input, const alica::RunningPlan* rp, const alica::Blackboard* globalBlackboard) {
                return expr->evaluate(input, rp, globalBlackboard);
            };
        }
        if (!_dynamic) {
            ScopedLibraryPath scope(_libraryPath);
            _dynamic = std::make_unique<alica::DynamicTransitionConditionCreator>();
        }
        return _dynamic->createConditions(conditionId, context);
    }

private:
    std::string _libraryPath;
    std::unique_ptr<alica::DynamicTransitionConditionCreator> _dynamic;
};

class SimPlanCreator : public alica::IPlanCreator
{
public:
    explicit SimPlanCreator(std::string libraryPath)
            : _libraryPath(std::move(libraryPath))
    {
    }

    std::unique_ptr<alica::BasicPlan> createPlan(int64_t planId, alica::PlanContext& context) override
    {
        if (context.planModel && context.planModel->getLibraryName().empty()) {
            return alica::BasicPlan::create(context);
        }
        if (!_dynamic) {
            ScopedLibraryPath scope(_libraryPath);
            _dynamic = std::make_unique<alica::DynamicPlanCreator>();
        }
        return _dynamic->createPlan(planId, context);
    }

private:
    std::string _libraryPath;
    std::unique_ptr<alica::DynamicPlanCreator> _dynamic;
};

class SimUtilityFunctionCreator : public alica::IUtilityCreator
{
public:
    explicit SimUtilityFunctionCreator(std::string libraryPath)
            : _libraryPath(std::move(libraryPath))
    {
    }

    std::shared_ptr<alica::BasicUtilityFunction> createUtility(int64_t utilityFunctionConfId, alica::UtilityFunctionContext& context) override
    {
        if (context.libraryName.empty()) {
            return alica::BasicUtilityFunction::create(context);
        }
        if (!_dynamic) {
            ScopedLibraryPath scope(_libraryPath);
            _dynamic = std::make_unique<alica::DynamicUtilityFunctionCreator>();
        }
        return _dynamic->createUtility(utilityFunctionConfId, context);
    }

private:
    std::string _libraryPath;
    std::unique_ptr<alica::DynamicUtilityFunctionCreator> _dynamic;
};

class SimBehaviourCreator : public alica::IBehaviourCreator
{
public:
    explicit SimBehaviourCreator(std::string libraryPath)
            : _libraryPath(std::move(libraryPath))
    {
    }

    std::unique_ptr<alica::BasicBehaviour> createBehaviour(int64_t behaviourId, alica::BehaviourContext& context) override
    {
        if (!_dynamic) {
            ScopedLibraryPath scope(_libraryPath);
            _dynamic = std::make_unique<alica::DynamicBehaviourCreator>();
        }
        return _dynamic->createBehaviour(behaviourId, context);
    }

private:
    std::string _libraryPath;
    std::unique_ptr<alica::DynamicBehaviourCreator> _dynamic;
};

class SimConstraintCreator : public alica::IConstraintCreator
{
public:
    explicit SimConstraintCreator(std::string libraryPath)
            : _libraryPath(std::move(libraryPath))
    {
    }

    std::shared_ptr<alica::BasicConstraint> createConstraint(int64_t constraintConfId, alica::ConstraintContext& context) override
    {
        if (!_dynamic) {
            ScopedLibraryPath scope(_libraryPath);
            _dynamic = std::make_unique<alica::DynamicConstraintCreator>();
        }
        return _dynamic->createConstraint(constraintConfId, context);
    }

private:
    std::string _libraryPath;
    std::unique_ptr<alica::DynamicConstraintCreator> _dynamic;
};

} // namespace

std::string sharedLibraryFileName(const std::string& name)
{
#ifdef __APPLE__
    return "lib" + name + ".dylib";
#else
    return "lib" + name + ".so";
#endif
}

LoadedWorld loadWorld(const std::string& plugin, const std::vector<std::string>& searchPath)
{
    const std::string fileName = sharedLibraryFileName(plugin);
    for (const std::string& dir : searchPath) {
        fs::path file = fs::path(dir) / fileName;
        if (!fs::exists(file)) {
            continue;
        }
        void* handle = dlopen(file.c_str(), RTLD_NOW | RTLD_GLOBAL);
        if (!handle) {
            throw std::runtime_error("cannot load world plugin " + file.string() + ": " + dlerror());
        }
        auto create = reinterpret_cast<CreateWorldFn>(dlsym(handle, ALICA_SIM_WORLD_SYMBOL));
        if (!create) {
            throw std::runtime_error("world plugin " + file.string() + " does not export " ALICA_SIM_WORLD_SYMBOL);
        }
        std::unique_ptr<World> world(create());
        if (!world) {
            throw std::runtime_error("world plugin " + file.string() + " returned no world");
        }
        return {std::move(world), fs::absolute(file).lexically_normal().string()};
    }
    throw std::runtime_error("world plugin " + fileName + " not found in: " + join(searchPath, ':'));
}

DynamicTeamFactory::DynamicTeamFactory(const TeamConfig& team)
        : _libraries(team.libraries)
        , _plans(team.plans)
        , _masterPlan(team.masterPlan)
{
}

std::vector<std::string> DynamicTeamFactory::librarySearchPath() const
{
    std::vector<std::string> path = _libraries;
    if (const char* env = std::getenv("LD_LIBRARY_PATH")) {
        for (const std::string& dir : tokenizeStr(env, ':')) {
            path.push_back(dir);
        }
    }
    return path;
}

AlicaCreators DynamicTeamFactory::creators()
{
    const std::string path = join(librarySearchPath(), ':');
    return AlicaCreators(std::make_unique<SimConditionCreator>(path), std::make_unique<SimUtilityFunctionCreator>(path),
            std::make_unique<SimConstraintCreator>(path), std::make_unique<SimBehaviourCreator>(path), std::make_unique<SimPlanCreator>(path),
            std::make_unique<SimTransitionConditionCreator>(path));
}

std::vector<std::pair<std::string, std::string>> DynamicTeamFactory::libraries() const
{
    const std::vector<std::string> path = librarySearchPath();
    std::vector<std::pair<std::string, std::string>> out;
    for (const std::string& name : planTreeLibraries(_plans, _masterPlan)) {
        out.emplace_back(name, fs::absolute(calculateLibraryCompleteName(path, name)).lexically_normal().string());
    }
    return out;
}

void runMatch(Match& match, double speed)
{
    match.start();
    const auto wallStart = std::chrono::steady_clock::now();
    while (!match.finished()) {
        if (speed > 0) {
            auto due = std::chrono::nanoseconds(static_cast<int64_t>(static_cast<double>(match.now().inNanoseconds()) / speed));
            std::this_thread::sleep_until(wallStart + due);
        }
        match.tick();
    }
    match.stop();
}

} // namespace alica::sim
