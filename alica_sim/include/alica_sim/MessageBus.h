#pragma once

#include "alica_sim/SimClock.h"
#include "alica_sim/World.h"

#include <engine/IAlicaCommunication.h>
#include <engine/containers/AgentAnnouncement.h>
#include <engine/containers/AgentQuery.h>
#include <engine/containers/AlicaEngineInfo.h>
#include <engine/containers/AllocationAuthorityInfo.h>
#include <engine/containers/PlanTreeInfo.h>
#include <engine/containers/RoleSwitch.h>
#include <engine/containers/SolverResult.h>
#include <engine/containers/SyncReady.h>
#include <engine/containers/SyncTalk.h>

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <utility>
#include <variant>
#include <vector>

namespace alica::sim
{

using AlicaMessage =
        std::variant<AllocationAuthorityInfo, AlicaEngineInfo, PlanTreeInfo, RoleSwitch, SyncReady, SyncTalk, SolverResult, AgentQuery, AgentAnnouncement>;

class MessageBus
{
public:
    using PositionLookup = std::function<bool(int64_t, AgentPosition&)>;

    void configure(const MessageBusRules& rules, uint64_t seed, PositionLookup positionLookup = {});
    const MessageBusRules& rules() const { return _rules; }

    int join(const AlicaCommunicationHandlers& handlers, const std::string& agentName = "", int64_t agentId = 0);
    void leave(int member);
    void post(int sender, AlicaMessage msg, AlicaTime sentAt = AlicaTime::zero());
    void deliver();
    void deliver(AlicaTime now);

    // Between hold() and release(), posted messages are kept back. release() sends them under the
    // rules, in post order, so members that joined in the meantime are recipients too.
    void hold() { _holding = true; }
    void release();

    size_t pending() const { return _queue.size() + _held.size(); }

private:
    struct Member
    {
        AlicaCommunicationHandlers handlers;
        std::string agentName;
        int64_t agentId = 0;
    };

    struct Envelope
    {
        AlicaTime deliverAt = AlicaTime::zero();
        uint64_t seq = 0;
        int sender = -1;
        int recipient = -1; // -1 broadcasts to all current members != sender
        AlicaMessage msg;
    };

    struct HeldMessage
    {
        int sender = -1;
        AlicaMessage msg;
        AlicaTime sentAt = AlicaTime::zero();
    };

    uint64_t nextRand();
    double nextUnitDouble();

    MessageBusRules _rules;
    uint64_t _rngState = 0;
    uint64_t _nextSeq = 0;
    PositionLookup _positionLookup;
    std::vector<std::shared_ptr<const Member>> _members;
    std::vector<Envelope> _queue;
    bool _holding = false;
    std::vector<HeldMessage> _held;
};

class SimCommunication : public IAlicaCommunication
{
public:
    SimCommunication(
            const AlicaCommunicationHandlers& handlers, MessageBus& bus, std::string agentName = "", int64_t agentId = 0, const MatchTime* time = nullptr)
            : IAlicaCommunication(handlers)
            , _bus(bus)
            , _agentName(std::move(agentName))
            , _agentId(agentId)
            , _time(time)
    {
    }

    void sendAllocationAuthority(const AllocationAuthorityInfo& m) const override { post(m); }
    void sendAlicaEngineInfo(const AlicaEngineInfo& m) const override { post(m); }
    void sendPlanTreeInfo(const PlanTreeInfo& m) const override { post(m); }
    void sendRoleSwitch(const RoleSwitch& m, AgentId) const override { post(m); }
    void sendSyncReady(const SyncReady& m) const override { post(m); }
    void sendSyncTalk(const SyncTalk& m) const override { post(m); }
    void sendSolverResult(const SolverResult& m) const override { post(m); }
    void sendAgentQuery(const AgentQuery& m) const override { post(m); }
    void sendAgentAnnouncement(const AgentAnnouncement& m) const override { post(m); }

    void startCommunication() override;
    void stopCommunication() override;

private:
    void post(AlicaMessage msg) const;

    MessageBus& _bus;
    std::string _agentName;
    int64_t _agentId = 0;
    const MatchTime* _time = nullptr;
    int _member = -1;
};

} // namespace alica::sim
