#include "TestIO.h"

#include <alica_sim/Match.h>
#include <alica_sim/Runner.h>

#include <engine/AlicaEngine.h>
#include <engine/IUtilityCreator.h>
#include <engine/blackboard/Blackboard.h>
#include <engine/logging/Logging.h>
#include <engine/teammanager/TeamManager.h>

#include <gtest/gtest.h>
#include <yaml-cpp/yaml.h>

#include <algorithm>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <map>
#include <set>
#include <sstream>
#include <string>
#include <vector>

#ifdef __APPLE__
#include <mach/mach.h>
#endif

namespace alica
{

class AlicaTestsEngineGetter
{
public:
    static const AlicaEngine& getEngine(const AlicaContext& context) { return *context._engine; }
};

} // namespace alica

namespace alica::sim
{
namespace
{

namespace fs = std::filesystem;
using alica_sim_test::TestIO;
using Events = std::vector<std::pair<std::string, int64_t>>;

constexpr int64_t kPeriod = 33333333;

MatchConfig testConfig(int teams, int playersPerTeam, double duration, const std::string& plans = "team/plans")
{
    std::ostringstream yaml;
    yaml << "{world: {plugin: alica_sim_test_world}, seed: 3, dt: 0.01, duration: " << duration
         << ", recordEvery: 5, engine: {Alica.EngineFrequency: 30}, teams: [";
    int id = 1;
    for (int t = 0; t < teams; ++t) {
        yaml << (t ? "," : "") << "{name: T" << t << ", plans: " << plans << ", libraries: [" << ALICA_SIM_TEST_TEAM_DIR
             << "], masterPlan: TestMaster, players: [";
        for (int p = 0; p < playersPerTeam; ++p, ++id) {
            yaml << (p ? "," : "") << "{name: t" << t << "p" << p << ", id: " << id << ", params: {n: " << id << "}, local: {DefaultRole: Player}}";
        }
        yaml << "]}";
    }
    yaml << "]}";
    return parseMatchConfig(YAML::Load(yaml.str()), ALICA_SIM_TEST_DIR);
}

std::unique_ptr<Match> makeMatch(const MatchConfig& config, std::ostream* replay = nullptr, TeamFactoryMaker makeTeamFactory = nullptr)
{
    LoadedWorld world = loadWorld(config.worldPlugin, {ALICA_SIM_TEST_WORLD_DIR});
    MatchOptions options;
    options.replay = replay;
    options.worldLibrary = world.file;
    if (!makeTeamFactory) {
        makeTeamFactory = [](const TeamConfig& team) { return std::make_unique<DynamicTeamFactory>(team); };
    }
    return std::make_unique<Match>(config, std::move(world.world), std::move(makeTeamFactory), options);
}

TestIO& io(Match& match, const std::string& agent)
{
    LockedBlackboardRO bb(*match.agent(agent).context().getGlobalBlackboardShared());
    return *std::any_cast<TestIO*>(bb.get<std::any>("io"));
}

std::string runToReplay(const MatchConfig& config, double speed)
{
    std::ostringstream replay;
    auto match = makeMatch(config, &replay);
    runMatch(*match, speed);
    return replay.str();
}

int threadCount()
{
#ifdef __APPLE__
    thread_act_array_t threads;
    mach_msg_type_number_t count = 0;
    if (task_threads(mach_task_self(), &threads, &count) != KERN_SUCCESS) {
        return -1;
    }
    for (mach_msg_type_number_t i = 0; i < count; ++i) {
        mach_port_deallocate(mach_task_self(), threads[i]);
    }
    vm_deallocate(mach_task_self(), reinterpret_cast<vm_address_t>(threads), count * sizeof(thread_t));
    return static_cast<int>(count);
#else
    int count = 0;
    for ([[maybe_unused]] const auto& entry : fs::directory_iterator("/proc/self/task")) {
        ++count;
    }
    return count;
#endif
}

TEST(MatchTest, PlanTransitionsHappenAtTheExpectedMatchTimes)
{
    auto match = makeMatch(testConfig(1, 1, 1.5));
    runMatch(*match, 0);
    EXPECT_EQ(match->ticks(), 150);
    EXPECT_EQ(match->now(), AlicaTime::milliseconds(1500));
    EXPECT_EQ(io(*match, "t0p0").events,
            (Events{{"SucceedFirst.init", 0}, {"SucceedFirst.run", 0}, {"SucceedFirst.run", 33000000}, {"Walk.init", kPeriod}, {"Rest.init", 31 * kPeriod}}));
}

TEST(MatchTest, ABehaviourSucceedingInItsFirstRunTriggersItsTransitionAtTheNextEngineIteration)
{
    auto match = makeMatch(testConfig(2, 2, 0.5));
    runMatch(*match, 0);
    for (const char* agent : {"t0p0", "t0p1", "t1p0", "t1p1"}) {
        const Events& events = io(*match, agent).events;
        auto firstRun = std::find_if(events.begin(), events.end(), [](const auto& e) { return e.first == "SucceedFirst.run"; });
        auto walk = std::find_if(events.begin(), events.end(), [](const auto& e) { return e.first == "Walk.init"; });
        ASSERT_NE(firstRun, events.end()) << agent;
        ASSERT_NE(walk, events.end()) << agent;
        EXPECT_EQ(walk->second - firstRun->second, kPeriod) << agent;
    }
}

TEST(MatchTest, FourAgentsAt30HzRunAtLeast50TimesFasterThanRealTime)
{
    const double duration = 30;
    auto match = makeMatch(testConfig(2, 2, duration));
    const auto start = std::chrono::steady_clock::now();
    runMatch(*match, 0);
    const double wall = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
    EXPECT_GE(duration / wall, 50.0) << "wall time " << wall << " s";
}

TEST(MatchTest, ReplaysAreIdenticalAcrossRunsAndSpeeds)
{
    const MatchConfig config = testConfig(2, 2, 1.2);
    const std::string first = runToReplay(config, 0);
    const std::string second = runToReplay(config, 0);
    const std::string paced = runToReplay(config, 1);
    EXPECT_EQ(first, second);
    EXPECT_EQ(first, paced);

    std::istringstream lines(first);
    std::vector<std::string> all;
    for (std::string line; std::getline(lines, line);) {
        all.push_back(line);
    }
    ASSERT_EQ(all.size(), 1u + 1u + 120u / 5u + 1u);
    YAML::Node header = YAML::Load(all.front());
    EXPECT_EQ(header["format"].as<std::string>(), "alica-sim-replay");
    EXPECT_EQ(header["match"]["teams"][1]["players"][0]["params"]["n"].as<int>(), 3);
    EXPECT_TRUE(header["match"]["effectiveConfig"]["t1p1"]["Alica"]["SimulatedTime"].as<bool>());
    EXPECT_EQ(header["match"]["effectiveConfig"]["t1p1"]["Local"]["DefaultRole"].as<std::string>(), "Player");
    EXPECT_EQ(header["provenance"]["world"]["sha256"].as<std::string>().size(), 64u);
    EXPECT_EQ(header["provenance"]["teams"]["T0"]["plans"].as<std::string>(), Match::planHash(config.teams[0].plans));
    EXPECT_EQ(header["provenance"]["teams"]["T1"]["libraries"]["alica_sim_test_team"]["sha256"].as<std::string>().size(), 64u);
    EXPECT_EQ(header["world"]["name"].as<std::string>(), "test_world");
    EXPECT_EQ(header["world"]["agents"].size(), 4u);
    EXPECT_EQ(YAML::Load(all[1])["tick"].as<int>(), 0);
    EXPECT_EQ(YAML::Load(all[2])["t"].as<double>(), 0.05);
    YAML::Node result = YAML::Load(all.back());
    EXPECT_EQ(result["ticks"].as<int>(), 120);
    EXPECT_EQ(result["result"]["t0p0"]["events"].size(), 5u);
}

// The test world with delivery rules and fixed player positions.
class DeliveryWorld : public World, public MessageDeliveryWorld
{
public:
    DeliveryWorld(std::unique_ptr<World> inner, const MessageBusRules& rules, std::map<int64_t, AgentPosition> positions)
            : _inner(std::move(inner))
            , _rules(rules)
            , _positions(std::move(positions))
    {
    }
    std::string name() const override { return _inner->name(); }
    std::string rulesVersion() const override { return _inner->rulesVersion(); }
    void configure(const YAML::Node& params, uint64_t seed) override { _inner->configure(params, seed); }
    std::any addAgent(const AgentSpec& spec) override { return _inner->addAgent(spec); }
    void sense(AlicaTime now) override { _inner->sense(now); }
    void step(AlicaTime now, AlicaTime dt) override { _inner->step(now, dt); }
    bool finished() const override { return _inner->finished(); }
    void writeHeader(JsonWriter& w) const override { _inner->writeHeader(w); }
    void writeFrame(JsonWriter& w) const override { _inner->writeFrame(w); }
    void writeResult(JsonWriter& w) const override { _inner->writeResult(w); }

    MessageBusRules messageBusRules() const override { return _rules; }
    void setPosition(int64_t agentId, AgentPosition position) { _positions[agentId] = position; }
    bool agentPosition(int64_t agentId, AgentPosition& out) const override
    {
        auto it = _positions.find(agentId);
        if (it == _positions.end()) {
            return false;
        }
        out = it->second;
        return true;
    }

private:
    std::unique_ptr<World> _inner;
    MessageBusRules _rules;
    std::map<int64_t, AgentPosition> _positions;
};

std::unique_ptr<Match> makeDeliveryMatch(
        const MatchConfig& config, const MessageBusRules& rules, std::map<int64_t, AgentPosition> positions = {}, std::ostream* replay = nullptr)
{
    LoadedWorld world = loadWorld(config.worldPlugin, {ALICA_SIM_TEST_WORLD_DIR});
    MatchOptions options;
    options.replay = replay;
    return std::make_unique<Match>(
            config, std::make_unique<DeliveryWorld>(std::move(world.world), rules, std::move(positions)),
            [](const TeamConfig& team) { return std::make_unique<DynamicTeamFactory>(team); }, options);
}

std::set<int64_t> knownAgents(Match& match, const std::string& agent)
{
    std::set<int64_t> ids;
    for (AgentId id : AlicaTestsEngineGetter::getEngine(match.agent(agent).context()).getTeamManager().getActiveAgentIds()) {
        ids.insert(static_cast<int64_t>(id));
    }
    return ids;
}

TEST(MatchTest, WithLatencyEveryPlayerHearsTheOthersAfterTheSameDelay)
{
    MessageBusRules rules;
    rules.latency = AlicaTime::milliseconds(50);
    auto match = makeDeliveryMatch(testConfig(1, 3, 1), rules);
    match->start();
    const std::vector<std::string> names{"t0p0", "t0p1", "t0p2"};
    for (int tick = 0; tick < 5; ++tick) { // up to t = 40 ms
        match->tick();
    }
    for (size_t i = 0; i < names.size(); ++i) {
        EXPECT_EQ(knownAgents(*match, names[i]), (std::set<int64_t>{static_cast<int64_t>(i) + 1})) << names[i];
    }
    match->tick(); // the messages arrive at t = 50 ms
    match->tick(); // the engines take them in at their next iteration, t = 67 ms
    for (const std::string& name : names) {
        EXPECT_EQ(knownAgents(*match, name), (std::set<int64_t>{1, 2, 3})) << name;
    }
    match->stop();
}

TEST(MatchTest, PlayersOutOfRangeDoNotHearEachOther)
{
    MessageBusRules rules;
    rules.maxRange = 10;
    auto match = makeDeliveryMatch(testConfig(1, 3, 0.5), rules, {{1, {0, 0}}, {2, {6, 0}}, {3, {12, 0}}});
    match->start();
    while (!match->finished()) {
        match->tick();
    }
    EXPECT_EQ(knownAgents(*match, "t0p0"), (std::set<int64_t>{1, 2}));
    EXPECT_EQ(knownAgents(*match, "t0p1"), (std::set<int64_t>{1, 2, 3}));
    EXPECT_EQ(knownAgents(*match, "t0p2"), (std::set<int64_t>{2, 3}));
    match->stop();
}

TEST(MatchTest, PlayersThatComeIntoRangeLearnOfEachOtherWithinAboutASecond)
{
    MessageBusRules rules;
    rules.maxRange = 15;
    auto meet = [&](const MatchConfig& config) {
        auto match = makeDeliveryMatch(config, rules, {{1, {0, 0}}, {2, {50, 0}}});
        match->start();
        while (match->now() < AlicaTime::milliseconds(1500)) {
            match->tick();
        }
        EXPECT_EQ(knownAgents(*match, "t0p0"), (std::set<int64_t>{1}));
        dynamic_cast<DeliveryWorld&>(match->world()).setPosition(2, {5, 0});
        while (match->now() < AlicaTime::milliseconds(2700)) {
            match->tick();
        }
        const std::set<int64_t> known = knownAgents(*match, "t0p0");
        match->stop();
        return known;
    };
    MatchConfig config = testConfig(1, 2, 5);
    EXPECT_EQ(meet(config), (std::set<int64_t>{1, 2}));

    // An interval set in the match config wins.
    config.engine.emplace_back("Alica.AgentAnnouncementTimeInterval", YAML::Node(20));
    EXPECT_EQ(meet(config), (std::set<int64_t>{1}));
}

TEST(MatchTest, DeliveryRulesAreInTheReplayHeaderAndKeepReplaysIdentical)
{
    MessageBusRules rules;
    rules.latency = AlicaTime::milliseconds(30);
    rules.jitter = AlicaTime::milliseconds(20);
    rules.dropProbability = 0.25;
    rules.maxRange = 15;
    auto run = [](const MessageBusRules& r) {
        std::ostringstream replay;
        auto match = makeDeliveryMatch(testConfig(2, 2, 1.2), r, {}, &replay);
        runMatch(*match, 0);
        return replay.str();
    };
    const std::string first = run(rules);
    EXPECT_EQ(first, run(rules));
    const YAML::Node header = YAML::Load(first.substr(0, first.find('\n')));
    EXPECT_EQ(header["match"]["effectiveConfig"]["t0p0"]["Alica"]["AgentAnnouncementTimeInterval"].as<int>(), 1);
    const YAML::Node bus = header["world"]["messageBus"];
    ASSERT_TRUE(bus);
    EXPECT_EQ(bus["latency"].as<double>(), 0.03);
    EXPECT_EQ(bus["jitter"].as<double>(), 0.02);
    EXPECT_EQ(bus["dropProbability"].as<double>(), 0.25);
    EXPECT_EQ(bus["maxRange"].as<double>(), 15.0);

    const std::string plain = run(MessageBusRules{});
    const YAML::Node plainHeader = YAML::Load(plain.substr(0, plain.find('\n')));
    EXPECT_FALSE(plainHeader["world"]["messageBus"]);
    EXPECT_EQ(plainHeader["match"]["effectiveConfig"]["t0p0"]["Alica"]["AgentAnnouncementTimeInterval"].as<int>(), 30);
}

TEST(MatchTest, TheEngineStartsNoThread)
{
    auto match = makeMatch(testConfig(2, 2, 2));
    const int before = threadCount();
    match->start();
    EXPECT_EQ(threadCount(), before);
    for (int i = 0; i < 100; ++i) {
        match->tick();
    }
    EXPECT_EQ(threadCount(), before);
    match->stop();
    EXPECT_EQ(threadCount(), before);
}

TEST(MatchTest, AnAlicaYamlInAPlanFolderIsAConfigError)
{
    const fs::path dir = fs::temp_directory_path() / "alica_sim_test_plans_with_config";
    fs::remove_all(dir);
    fs::create_directories(dir);
    fs::copy(fs::path(ALICA_SIM_TEST_DIR) / "team/plans", dir, fs::copy_options::recursive);
    std::ofstream(dir / "Alica.yaml") << "Alica: {}\n";
    auto match = makeMatch(testConfig(1, 1, 1, dir.string()));
    EXPECT_THROW(match->start(), ConfigError);
    fs::remove_all(dir);
}

fs::path copyPlans(const std::string& name)
{
    const fs::path dir = fs::temp_directory_path() / ("alica_sim_test_plans_" + name);
    fs::remove_all(dir);
    fs::create_directories(dir);
    fs::copy(fs::path(ALICA_SIM_TEST_DIR) / "team/plans", dir, fs::copy_options::recursive);
    return dir;
}

TEST(MatchTest, AnUnknownRoleIsAConfigError)
{
    MatchConfig config = testConfig(1, 1, 1);
    config.teams[0].players[0].local["DefaultRole"] = "Goalie";
    auto match = makeMatch(config);
    EXPECT_THROW(match->start(), ConfigError);
}

TEST(MatchTest, AMissingMasterPlanIsAConfigError)
{
    MatchConfig config = testConfig(1, 1, 1);
    config.teams[0].masterPlan = "Nope";
    auto match = makeMatch(config);
    EXPECT_THROW(match->start(), ConfigError);
}

TEST(MatchTest, AMissingRoleSetIsAConfigError)
{
    const fs::path dir = copyPlans("without_role_set");
    fs::remove(dir / "RoleSet.rst");
    auto match = makeMatch(testConfig(1, 1, 1, dir.string()));
    EXPECT_THROW(match->start(), ConfigError);
    fs::remove_all(dir);
}

TEST(MatchTest, AMissingPlanTreeFileIsAConfigError)
{
    const fs::path dir = copyPlans("without_walk");
    fs::remove(dir / "Walk.beh");
    auto match = makeMatch(testConfig(1, 1, 1, dir.string()));
    EXPECT_THROW(match->start(), ConfigError);
    fs::remove_all(dir);
}

TEST(MatchTest, AnInvalidEngineOptionIsAConfigError)
{
    MatchConfig config = testConfig(1, 1, 1);
    config.engine.emplace_back("Alica.EngineFrequency", YAML::Node(2000));
    auto match = makeMatch(config);
    EXPECT_THROW(match->start(), ConfigError);
}

TEST(MatchTest, AReferenceInACommentDoesNotStopTheMatch)
{
    const fs::path dir = copyPlans("with_reference_comment");
    const fs::path master = dir / "TestMaster.pml";
    std::ifstream in(master);
    std::string text((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    in.close();
    text.replace(text.find(R"("comment": "",)"), 14, R"("comment": "see Walk.beh#12 for the old id",)");
    std::ofstream(master) << text;
    auto match = makeMatch(testConfig(1, 1, 0.2, dir.string()));
    runMatch(*match, 0);
    EXPECT_EQ(match->ticks(), 20);
    fs::remove_all(dir);
}

TEST(MatchTest, AnUnusedPlanWithAnUnknownLibraryDoesNotStopTheMatch)
{
    const fs::path dir = copyPlans("with_unused_plan");
    std::ofstream(dir / "Old.pml") << R"({"id": 1, "name": "Old", "libraryName": "retired_lib", "states": []})";
    std::ostringstream replay;
    auto match = makeMatch(testConfig(1, 1, 0.2, dir.string()), &replay);
    runMatch(*match, 0);
    EXPECT_EQ(match->ticks(), 20);
    EXPECT_EQ(replay.str().find("retired_lib"), std::string::npos);
    fs::remove_all(dir);
}

int destroyedUtilityCreators = 0;

class TrackedUtilityCreator : public IUtilityCreator
{
public:
    explicit TrackedUtilityCreator(std::unique_ptr<IUtilityCreator> inner)
            : _inner(std::move(inner))
    {
    }
    ~TrackedUtilityCreator() override { ++destroyedUtilityCreators; }
    std::shared_ptr<BasicUtilityFunction> createUtility(int64_t id, UtilityFunctionContext& context) override { return _inner->createUtility(id, context); }

private:
    std::unique_ptr<IUtilityCreator> _inner;
};

class TrackedTeamFactory : public DynamicTeamFactory
{
public:
    using DynamicTeamFactory::DynamicTeamFactory;
    AlicaCreators creators() override
    {
        AlicaCreators c = DynamicTeamFactory::creators();
        return AlicaCreators(std::move(c.conditionCreator), std::make_unique<TrackedUtilityCreator>(std::move(c.utilityCreator)),
                std::move(c.constraintCreator), std::move(c.behaviourCreator), std::move(c.planCreator), std::move(c.transitionConditionCreator));
    }
};

TEST(MatchTest, TheCreatorsLiveUntilTheEngineIsDestroyed)
{
    destroyedUtilityCreators = 0;
    auto match = makeMatch(testConfig(1, 2, 0.5), nullptr, [](const TeamConfig& team) { return std::make_unique<TrackedTeamFactory>(team); });
    match->start();
    EXPECT_EQ(destroyedUtilityCreators, 0);
    while (!match->finished()) {
        match->tick();
    }
    match->stop();
    EXPECT_EQ(destroyedUtilityCreators, 0);
    match.reset();
    EXPECT_EQ(destroyedUtilityCreators, 2);
}

TEST(MatchTest, AnAgentStoppingItselfInACallbackStopsAfterTheCallbackReturns)
{
    auto match = makeMatch(testConfig(1, 2, 1.5));
    match->start();
    Agent& agent = match->agent("t0p0");
    bool runningRightAfterStop = false;
    io(*match, "t0p0").onEvent = [&](const std::string& what) {
        if (what == "Walk.init") {
            agent.stop();
            runningRightAfterStop = agent.running();
        }
    };
    while (!match->finished()) {
        match->tick();
    }
    EXPECT_TRUE(runningRightAfterStop);
    EXPECT_FALSE(agent.running());
    EXPECT_EQ(io(*match, "t0p0").events.back(), (std::pair<std::string, int64_t>{"Walk.init", kPeriod}));
    EXPECT_EQ(io(*match, "t0p1").events.back(), (std::pair<std::string, int64_t>{"Rest.init", 31 * kPeriod}));
    match->stop();
}

class LimitedBuffer : public std::streambuf
{
public:
    LimitedBuffer(size_t limit, bool failSync)
            : _limit(limit)
            , _failSync(failSync)
    {
    }

protected:
    int_type overflow(int_type c) override
    {
        if (_written >= _limit) {
            return traits_type::eof();
        }
        ++_written;
        return traits_type::not_eof(c);
    }
    int sync() override { return _failSync ? -1 : 0; }

private:
    size_t _written = 0;
    size_t _limit;
    bool _failSync;
};

TEST(MatchTest, AReplayWriteFailureStopsTheMatch)
{
    const size_t headerAndFirstFrame = runToReplay(testConfig(1, 1, 1), 0).find("\"tick\":5");
    for (size_t limit : {size_t(0), headerAndFirstFrame}) {
        LimitedBuffer buffer(limit, false);
        std::ostream replay(&buffer);
        auto match = makeMatch(testConfig(1, 1, 1), &replay);
        EXPECT_THROW(runMatch(*match, 0), std::runtime_error) << limit;
        EXPECT_LT(match->ticks(), 100) << limit;
    }
}

TEST(MatchTest, AReplayFlushFailureStopsTheMatch)
{
    LimitedBuffer buffer(SIZE_MAX, true);
    std::ostream replay(&buffer);
    auto match = makeMatch(testConfig(1, 1, 1), &replay);
    EXPECT_THROW(runMatch(*match, 0), std::runtime_error);
    EXPECT_EQ(match->ticks(), 100);
}

TEST(MatchTest, AnAgentStoppingItselfWhileTerminatingFinishesCleanly)
{
    auto match = makeMatch(testConfig(1, 1, 1.5));
    match->start();
    Agent& agent = match->agent("t0p0");
    int terminations = 0;
    io(*match, "t0p0").onEvent = [&](const std::string& what) {
        if (what == "Rest.terminate") {
            ++terminations;
            agent.stop();
        }
    };
    while (!match->finished()) {
        match->tick();
    }
    match->stop();
    EXPECT_EQ(terminations, 1);
    EXPECT_FALSE(agent.running());
}

TEST(MatchTest, TwoAgentsStoppingEachOtherWhileTerminatingFinishCleanly)
{
    auto match = makeMatch(testConfig(1, 2, 1.5));
    match->start();
    Agent& first = match->agent("t0p0");
    Agent& second = match->agent("t0p1");
    int terminations = 0;
    io(*match, "t0p0").onEvent = [&](const std::string& what) {
        if (what == "Rest.terminate") {
            ++terminations;
            second.stop();
        }
    };
    io(*match, "t0p1").onEvent = [&](const std::string& what) {
        if (what == "Rest.terminate") {
            ++terminations;
            first.stop();
        }
    };
    while (!match->finished()) {
        match->tick();
    }
    match->stop();
    EXPECT_EQ(terminations, 2);
    EXPECT_FALSE(first.running());
    EXPECT_FALSE(second.running());
}

bool hasLine(const std::string& log, const std::string& prefix, const std::string& text)
{
    std::istringstream lines(log);
    for (std::string line; std::getline(lines, line);) {
        if (line.rfind(prefix, 0) == 0 && line.find(text) != std::string::npos) {
            return true;
        }
    }
    return false;
}

TEST(MatchTest, LogLinesCarryTheNameOfTheAgentThatWroteThem)
{
    MatchConfig config = testConfig(1, 2, 0.5);
    config.engine.emplace_back("Alica.Logging.Verbosity", YAML::Node("INFO"));
    auto match = makeMatch(config);
    testing::internal::CaptureStdout();
    testing::internal::CaptureStderr();
    match->start();
    for (const char* agent : {"t0p0", "t0p1"}) {
        io(*match, agent).onEvent = [agent](const std::string& what) { Logging::logWarn("SimLoggerTest") << agent << " " << what; };
    }
    while (!match->finished()) {
        match->tick();
    }
    match->stop();
    const std::string out = testing::internal::GetCapturedStdout();
    const std::string err = testing::internal::GetCapturedStderr();
    for (const std::string agent : {"t0p0", "t0p1"}) {
        const std::string other = agent == "t0p0" ? "t0p1" : "t0p0";
        EXPECT_TRUE(hasLine(out, "[INFO][" + agent + "]", "Engine started!")) << out;
        EXPECT_TRUE(hasLine(err, "[WARNING][" + agent + "][SimLoggerTest]: ", agent + " Walk.init")) << err;
        EXPECT_TRUE(hasLine(err, "[WARNING][" + agent + "][SimLoggerTest]: ", agent + " Walk.terminate")) << err;
        EXPECT_FALSE(hasLine(err, "[WARNING][" + other + "][SimLoggerTest]: ", agent + " ")) << err;
    }
}

TEST(MatchTest, AStopFromABehaviourEndsTheMatchCleanly)
{
    MatchConfig config = testConfig(1, 2, 1.5);
    config.recordEvery = 1;
    std::ostringstream replay;
    auto match = makeMatch(config, &replay);
    match->start();
    io(*match, "t0p0").onEvent = [&](const std::string& what) {
        if (what == "Walk.init") {
            match->stop();
        }
    };
    while (!match->finished()) {
        match->tick();
    }
    match->stop();

    EXPECT_FALSE(match->agent("t0p0").running());
    EXPECT_FALSE(match->agent("t0p1").running());
    EXPECT_EQ(match->ticks(), 3);
    EXPECT_EQ(io(*match, "t0p0").events.back(), (std::pair<std::string, int64_t>{"Walk.init", kPeriod}));
    EXPECT_EQ(io(*match, "t0p1").events.back(), (std::pair<std::string, int64_t>{"SucceedFirst.run", 33000000}));
    std::istringstream lines(replay.str());
    std::vector<std::string> all;
    for (std::string line; std::getline(lines, line);) {
        all.push_back(line);
    }
    ASSERT_EQ(all.size(), 6u);
    for (int tick = 0; tick <= 3; ++tick) {
        EXPECT_EQ(YAML::Load(all[1 + tick])["tick"].as<int>(), tick);
    }
    EXPECT_TRUE(YAML::Load(all.back())["result"]);
    EXPECT_EQ(YAML::Load(all.back())["ticks"].as<int>(), 3);
}

TEST(MatchTest, AStopAfterATickThrewEndsTheMatch)
{
    std::ostringstream replay;
    auto match = makeMatch(testConfig(1, 2, 1.5), &replay);
    match->start();
    io(*match, "t0p0").onEvent = [](const std::string& what) {
        if (what == "Walk.init") {
            throw std::runtime_error("behaviour failed");
        }
    };
    EXPECT_THROW(
            {
                while (!match->finished()) {
                    match->tick();
                }
            },
            std::runtime_error);
    match->stop();
    EXPECT_FALSE(match->agent("t0p0").running());
    EXPECT_FALSE(match->agent("t0p1").running());
    EXPECT_TRUE(match->finished());
    EXPECT_FALSE(match->resultLine().empty());
    std::istringstream lines(replay.str());
    std::string last;
    for (std::string line; std::getline(lines, line);) {
        last = line;
    }
    EXPECT_EQ(last, match->resultLine());
}

TEST(MatchTest, APlayerWithoutARoleIsAConfigError)
{
    MatchConfig config = testConfig(1, 1, 1);
    config.teams[0].players[0].local = YAML::Node(YAML::NodeType::Map);
    auto match = makeMatch(config);
    EXPECT_THROW(match->start(), ConfigError);
}

TEST(MatchTest, RecordsPerTickActivePlanStateAndTaskAllocation)
{
    MatchConfig config = testConfig(1, 1, 1.5);
    config.recordAgentStates = true;
    std::ostringstream replay;
    auto match = makeMatch(config, &replay);
    runMatch(*match, 0);

    const std::string out = replay.str();
    EXPECT_NE(out.find("\"recordAgentStates\":true"), std::string::npos);
    EXPECT_NE(out.find("\"agentStates\":{"), std::string::npos);
    EXPECT_NE(out.find("\"t0p0\":{"), std::string::npos);
    EXPECT_NE(out.find("\"role\":\"Player\""), std::string::npos);
    EXPECT_NE(out.find("\"plan\":\"TestMaster\""), std::string::npos);
    EXPECT_NE(out.find("\"task\":\"Play\""), std::string::npos);
    EXPECT_NE(out.find("\"state\":\"Move\""), std::string::npos);
    EXPECT_NE(out.find("\"state\":\"Done\""), std::string::npos);
    EXPECT_NE(out.find("\"plan\":\"Walk\",\"behaviour\":true"), std::string::npos);
    EXPECT_NE(out.find("\"plan\":\"Rest\",\"behaviour\":true"), std::string::npos);
}

} // namespace
} // namespace alica::sim
