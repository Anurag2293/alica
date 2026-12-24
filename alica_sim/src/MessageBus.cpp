#include "alica_sim/MessageBus.h"
#include "alica_sim/Numeric.h"
#include "alica_sim/SimLogger.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <memory>
#include <stdexcept>

namespace alica::sim
{

namespace
{

struct Dispatch
{
    const AlicaCommunicationHandlers& h;

    void operator()(const AllocationAuthorityInfo& m) const { call(h.incomingAuthorityMessageHandler, m); }
    void operator()(const AlicaEngineInfo&) const {}
    void operator()(const PlanTreeInfo& m) const { callShared(h.planTreeInfohandler, m); }
    void operator()(const RoleSwitch&) const {}
    void operator()(const SyncReady& m) const { callShared(h.onSyncReadyHandler, m); }
    void operator()(const SyncTalk& m) const { callShared(h.onSyncTalkHandler, m); }
    void operator()(const SolverResult& m) const { call(h.onSolverResultHandler, m); }
    void operator()(const AgentQuery& m) const { call(h.agentQueryHandler, m); }
    void operator()(const AgentAnnouncement& m) const { call(h.agentAnnouncementHandler, m); }

    template <class F, class M>
    static void call(const F& f, const M& m)
    {
        if (f) {
            f(m);
        }
    }

    template <class F, class M>
    static void callShared(const F& f, const M& m)
    {
        if (f) {
            f(std::make_shared<M>(m));
        }
    }
};

} // namespace

void MessageBus::configure(const MessageBusRules& rules, uint64_t seed, PositionLookup positionLookup)
{
    if (rules.latency < AlicaTime::zero()) {
        throw std::invalid_argument("MessageBusRules: latency must be >= 0");
    }
    if (rules.jitter < AlicaTime::zero()) {
        throw std::invalid_argument("MessageBusRules: jitter must be >= 0");
    }
    if (!isFinite(rules.dropProbability) || rules.dropProbability < 0.0 || rules.dropProbability > 1.0) {
        throw std::invalid_argument("MessageBusRules: dropProbability must be in [0, 1]");
    }
    if (!isFinite(rules.maxRange) || rules.maxRange < 0.0) {
        throw std::invalid_argument("MessageBusRules: maxRange must be finite and >= 0");
    }
    _rules = rules;
    _rngState = seed ^ 0x9e3779b97f4a7c15ULL;
    _positionLookup = std::move(positionLookup);
}

uint64_t MessageBus::nextRand()
{
    // Portable SplitMix64 generator for cross-platform bit-exact determinism.
    uint64_t z = (_rngState += 0x9e3779b97f4a7c15ULL);
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
    return z ^ (z >> 31);
}

double MessageBus::nextUnitDouble()
{
    // 53 bits of precision uniformly distributed in [0, 1).
    return static_cast<double>(nextRand() >> 11) * (1.0 / 9007199254740992.0);
}

int MessageBus::join(const AlicaCommunicationHandlers& handlers, const std::string& agentName, int64_t agentId)
{
    _members.push_back(std::make_shared<const Member>(Member{handlers, agentName, agentId}));
    return static_cast<int>(_members.size()) - 1;
}

void MessageBus::leave(int member)
{
    if (member >= 0 && member < static_cast<int>(_members.size())) {
        _members[member].reset();
    }
}

void MessageBus::post(int sender, AlicaMessage msg, AlicaTime sentAt)
{
    if (_holding) {
        _held.push_back(HeldMessage{sender, std::move(msg), sentAt});
        return;
    }
    if (_rules.isDefault()) {
        _queue.push_back(Envelope{sentAt, _nextSeq++, sender, -1, std::move(msg)});
        return;
    }

    const bool checkRange = _rules.maxRange > 0.0 && static_cast<bool>(_positionLookup);
    AgentPosition senderPos{};
    bool hasSenderPos = false;
    if (checkRange && sender >= 0 && sender < static_cast<int>(_members.size()) && _members[sender]) {
        hasSenderPos = _positionLookup(_members[sender]->agentId, senderPos);
    }
    const double maxRangeSq = _rules.maxRange * _rules.maxRange;

    for (size_t i = 0; i < _members.size(); ++i) {
        if (static_cast<int>(i) == sender || !_members[i]) {
            continue;
        }
        if (checkRange && hasSenderPos) {
            AgentPosition recipientPos{};
            if (_positionLookup(_members[i]->agentId, recipientPos)) {
                const double dx = recipientPos.x - senderPos.x;
                const double dy = recipientPos.y - senderPos.y;
                if (dx * dx + dy * dy > maxRangeSq) {
                    continue;
                }
            }
        }
        if (_rules.dropProbability > 0.0) {
            if (_rules.dropProbability >= 1.0 || nextUnitDouble() < _rules.dropProbability) {
                continue;
            }
        }
        AlicaTime delay = _rules.latency;
        if (_rules.jitter > AlicaTime::zero()) {
            const uint64_t span = static_cast<uint64_t>(_rules.jitter.inNanoseconds()) + 1ULL;
            delay = delay + AlicaTime::nanoseconds(static_cast<int64_t>(nextRand() % span));
        }
        _queue.push_back(Envelope{sentAt + delay, _nextSeq++, sender, static_cast<int>(i), msg});
    }
}

void MessageBus::release()
{
    _holding = false;
    std::vector<HeldMessage> held;
    held.swap(_held);
    for (HeldMessage& h : held) {
        post(h.sender, std::move(h.msg), h.sentAt);
    }
}

void MessageBus::deliver()
{
    deliver(AlicaTime::nanoseconds(std::numeric_limits<int64_t>::max()));
}

void MessageBus::deliver(AlicaTime now)
{
    std::vector<Envelope> due;
    std::vector<Envelope> future;
    due.reserve(_queue.size());
    for (auto& env : _queue) {
        if (env.deliverAt <= now) {
            due.push_back(std::move(env));
        } else {
            future.push_back(std::move(env));
        }
    }
    _queue.swap(future);

    std::stable_sort(due.begin(), due.end(), [](const Envelope& a, const Envelope& b) {
        if (a.deliverAt != b.deliverAt) {
            return a.deliverAt < b.deliverAt;
        }
        return a.seq < b.seq;
    });

    for (const auto& env : due) {
        if (env.recipient >= 0) {
            if (env.recipient < static_cast<int>(_members.size()) && _members[env.recipient]) {
                std::shared_ptr<const Member> member = _members[env.recipient];
                SimLogger::AgentScope scope(member->agentName);
                std::visit(Dispatch{member->handlers}, env.msg);
            }
        } else {
            for (size_t i = 0; i < _members.size(); ++i) {
                if (static_cast<int>(i) == env.sender || !_members[i]) {
                    continue;
                }
                std::shared_ptr<const Member> member = _members[i];
                SimLogger::AgentScope scope(member->agentName);
                std::visit(Dispatch{member->handlers}, env.msg);
            }
        }
    }
}

void SimCommunication::startCommunication()
{
    if (_member < 0) {
        _member = _bus.join(_callbacks, _agentName, _agentId);
    }
}

void SimCommunication::stopCommunication()
{
    _bus.leave(_member);
    _member = -1;
}

void SimCommunication::post(AlicaMessage msg) const
{
    if (_member >= 0) {
        const AlicaTime sentAt = _time ? _time->now() : AlicaTime::zero();
        _bus.post(_member, std::move(msg), sentAt);
    }
}

} // namespace alica::sim
