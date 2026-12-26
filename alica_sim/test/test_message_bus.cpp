#include <alica_sim/MessageBus.h>

#include <gtest/gtest.h>

#include <map>
#include <stdexcept>
#include <string>
#include <vector>

namespace alica::sim
{
namespace
{

struct Inbox
{
    std::vector<std::string> received;

    AlicaCommunicationHandlers handlers(const std::string& name)
    {
        AlicaCommunicationHandlers h;
        h.agentQueryHandler = [this, name](const AgentQuery& q) { received.push_back(name + ":query:" + std::to_string(q.senderID)); };
        h.planTreeInfohandler = [this, name](std::shared_ptr<PlanTreeInfo> p) { received.push_back(name + ":tree:" + std::to_string(p->senderID)); };
        return h;
    }
};

AgentQuery query(AgentId sender)
{
    AgentQuery q;
    q.senderID = sender;
    return q;
}

TEST(MessageBusTest, DeliversInSendOrderToEveryoneButTheSender)
{
    MessageBus bus;
    Inbox inbox;
    int a = bus.join(inbox.handlers("a"));
    int b = bus.join(inbox.handlers("b"));
    bus.join(inbox.handlers("c"));
    PlanTreeInfo tree;
    tree.senderID = 2;
    bus.post(a, query(1));
    bus.post(b, tree);
    EXPECT_TRUE(inbox.received.empty());
    bus.deliver();
    EXPECT_EQ(inbox.received, (std::vector<std::string>{"b:query:1", "c:query:1", "a:tree:2", "c:tree:2"}));
}

TEST(MessageBusTest, MessagesPostedDuringDeliveryWaitForTheNextCall)
{
    MessageBus bus;
    std::vector<std::string> received;
    int a = 0;
    int b = 0;
    AlicaCommunicationHandlers ha;
    ha.agentQueryHandler = [&](const AgentQuery& q) { received.push_back("a:" + std::to_string(q.senderID)); };
    AlicaCommunicationHandlers hb;
    hb.agentQueryHandler = [&](const AgentQuery& q) {
        received.push_back("b:" + std::to_string(q.senderID));
        bus.post(b, query(q.senderID + 10));
    };
    a = bus.join(ha);
    b = bus.join(hb);
    bus.post(a, query(1));
    bus.deliver();
    EXPECT_EQ(received, (std::vector<std::string>{"b:1"}));
    EXPECT_EQ(bus.pending(), 1u);
    bus.deliver();
    EXPECT_EQ(received, (std::vector<std::string>{"b:1", "a:11"}));
}

TEST(MessageBusTest, TeamsAreIsolatedAndLeftMembersHearNothing)
{
    MessageBus blue;
    MessageBus red;
    Inbox inbox;
    int b1 = blue.join(inbox.handlers("b1"));
    int b2 = blue.join(inbox.handlers("b2"));
    red.join(inbox.handlers("r1"));
    blue.post(b1, query(1));
    blue.leave(b2);
    blue.deliver();
    red.deliver();
    EXPECT_TRUE(inbox.received.empty());
    int b3 = blue.join(inbox.handlers("b3"));
    blue.post(b3, query(3));
    blue.deliver();
    red.deliver();
    EXPECT_EQ(inbox.received, (std::vector<std::string>{"b1:query:3"}));
}

TEST(MessageBusTest, SimCommunicationPostsOnlyWhileStarted)
{
    MessageBus bus;
    Inbox inbox;
    bus.join(inbox.handlers("listener"));
    SimCommunication comm(inbox.handlers("self"), bus);
    comm.sendAgentQuery(query(5));
    EXPECT_EQ(bus.pending(), 0u);
    comm.startCommunication();
    comm.sendAgentQuery(query(6));
    comm.sendRoleSwitch(RoleSwitch(), 6);
    bus.deliver();
    EXPECT_EQ(inbox.received, (std::vector<std::string>{"listener:query:6"}));
    comm.stopCommunication();
    comm.sendAgentQuery(query(7));
    EXPECT_EQ(bus.pending(), 0u);
}

TEST(MessageBusTest, LatencyDelaysDeliveryUntilDueTime)
{
    MessageBus bus;
    MessageBusRules rules;
    rules.latency = AlicaTime::milliseconds(50);
    bus.configure(rules, 42);

    Inbox inbox;
    int a = bus.join(inbox.handlers("a"), "a", 1);
    bus.join(inbox.handlers("b"), "b", 2);

    bus.post(a, query(1), AlicaTime::milliseconds(100));
    EXPECT_EQ(bus.pending(), 1u);

    bus.deliver(AlicaTime::milliseconds(149));
    EXPECT_TRUE(inbox.received.empty());
    EXPECT_EQ(bus.pending(), 1u);

    bus.deliver(AlicaTime::milliseconds(150));
    EXPECT_EQ(inbox.received, (std::vector<std::string>{"b:query:1"}));
    EXPECT_EQ(bus.pending(), 0u);
}

TEST(MessageBusTest, MaxRangeFiltersOutOfRangeRecipients)
{
    std::map<int64_t, AgentPosition> positions{
            {1, {0.0, 0.0}},
            {2, {5.0, 0.0}},
            {3, {12.0, 0.0}},
    };
    MessageBus bus;
    MessageBusRules rules;
    rules.maxRange = 10.0;
    bus.configure(rules, 7, [&](int64_t id, AgentPosition& out) {
        auto it = positions.find(id);
        if (it == positions.end()) {
            return false;
        }
        out = it->second;
        return true;
    });

    Inbox inbox;
    int a = bus.join(inbox.handlers("a"), "a", 1);
    bus.join(inbox.handlers("b"), "b", 2);
    bus.join(inbox.handlers("c"), "c", 3);

    bus.post(a, query(1), AlicaTime::zero());
    bus.deliver(AlicaTime::zero());
    EXPECT_EQ(inbox.received, (std::vector<std::string>{"b:query:1"}));

    // Move c within range -> next transmission reaches both b and c
    positions[3] = {8.0, 0.0};
    inbox.received.clear();
    bus.post(a, query(2), AlicaTime::milliseconds(10));
    bus.deliver(AlicaTime::milliseconds(10));
    EXPECT_EQ(inbox.received, (std::vector<std::string>{"b:query:2", "c:query:2"}));
}

TEST(MessageBusTest, DropAndJitterAreDeterministicForSameSeed)
{
    auto runOnce = [](uint64_t seed) {
        MessageBus bus;
        MessageBusRules rules;
        rules.latency = AlicaTime::milliseconds(10);
        rules.jitter = AlicaTime::milliseconds(20);
        rules.dropProbability = 0.4;
        bus.configure(rules, seed);

        Inbox inbox;
        int a = bus.join(inbox.handlers("a"), "a", 1);
        bus.join(inbox.handlers("b"), "b", 2);
        bus.join(inbox.handlers("c"), "c", 3);

        for (int i = 0; i < 40; ++i) {
            const AlicaTime t = AlicaTime::milliseconds(i * 10);
            bus.post(a, query(i), t);
            bus.deliver(t);
        }
        bus.deliver(AlicaTime::milliseconds(1000));
        return inbox.received;
    };

    const auto first = runOnce(12345);
    const auto second = runOnce(12345);
    const auto other = runOnce(99999);
    EXPECT_EQ(first, second);
    EXPECT_GT(first.size(), 10u);
    EXPECT_LT(first.size(), 80u);
    EXPECT_NE(first, other);
}

TEST(MessageBusTest, HeldMessagesReachMembersThatJoinBeforeTheRelease)
{
    MessageBus bus;
    MessageBusRules rules;
    rules.latency = AlicaTime::milliseconds(50);
    bus.configure(rules, 42);
    bus.hold();

    Inbox inbox;
    int a = bus.join(inbox.handlers("a"), "a", 1);
    bus.post(a, query(1), AlicaTime::zero());
    int b = bus.join(inbox.handlers("b"), "b", 2);
    bus.post(b, query(2), AlicaTime::zero());
    bus.deliver(AlicaTime::milliseconds(50));
    EXPECT_TRUE(inbox.received.empty());
    EXPECT_EQ(bus.pending(), 2u);

    bus.release();
    bus.deliver(AlicaTime::milliseconds(49));
    EXPECT_TRUE(inbox.received.empty());
    bus.deliver(AlicaTime::milliseconds(50));
    EXPECT_EQ(inbox.received, (std::vector<std::string>{"b:query:1", "a:query:2"}));
}

TEST(MessageBusTest, RejectsInvalidRules)
{
    MessageBus bus;
    MessageBusRules negLatency;
    negLatency.latency = AlicaTime::milliseconds(-1);
    EXPECT_THROW(bus.configure(negLatency, 1), std::invalid_argument);

    MessageBusRules badDrop;
    badDrop.dropProbability = 1.5;
    EXPECT_THROW(bus.configure(badDrop, 1), std::invalid_argument);

    MessageBusRules badRange;
    badRange.maxRange = -2.0;
    EXPECT_THROW(bus.configure(badRange, 1), std::invalid_argument);
}

} // namespace
} // namespace alica::sim
