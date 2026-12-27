# Agent Canvas

Agent Canvas lets a human start, supervise, and review agent work. Its language
distinguishes the human's request, the work performed, and the decisions needed
to continue or finish that work.

## Language

**Root conductor**:
The human's conversational coordinator for creating and inspecting work. It
delegates repository work to workers and presents decisions and results to the human.

**Root request**:
One request submitted by the human to the root conductor. Answering it does not
necessarily finish the work it initiated.
_Avoid_: Task, when referring only to the submitted message.

**Root conversation**:
A history of exchanges between the human and the root conductor. Starting a
fresh conversation leaves submitted requests and unfinished work intact; later
results and decisions from that work can appear in the fresh conversation.

**Root generation**:
A group of root execution attempts sharing a recovery boundary. Replacing it
does not replace the initiatives or workers created by those attempts.

**Root attempt**:
One execution of a root request. Retrying an attempt preserves the request's
identity and any work already accepted for it.

**Initiative**:
A supervised objective associated with a worker and its child conductor.
Its completion is distinct from an individual worker turn ending.

**Worker**:
The agent that performs the work for an initiative.

**Child conductor**:
The agent that supervises an initiative's worker and asks the human for decisions
that the human owns.

**Session**:
An agent's conversation and recorded activity. Root conductors, child conductors,
and workers can each have sessions.
_Avoid_: Task, when referring to an internal agent's conversation.

**Launch receipt**:
The saved acknowledgment that a delegation has been accepted, identifying its
work and current launch progress. Acceptance does not mean the worker has started
or completed the task.

**Worker report**:
The worker's account of its activity and results. It is not independent
verification or human confirmation of initiative completion.

**Discovered work**:
Existing work made visible through inspection. Inspection alone does not make
it work delegated by the root.

**Human action**:
An unresolved decision that requires a human response, such as an approval,
answer, or confirmation of initiative completion. Routine internal agent turn
completion is not a human action.
_Avoid_: Attention, when conflating decisions with unread results.

**Unread result**:
A delivered task result the human has not yet read. Reading it is separate
from answering a human action or confirming initiative completion.

**Unfinished task**:
Work that has not reached its confirmed terminal outcome, including work waiting
for input, a worker result, or human completion confirmation. It need not be
actively executing to remain unfinished.

**Completion confirmation**:
The human's explicit decision that an initiative is complete. A worker finishing
a turn or reporting success does not supply this confirmation.

**Task follow-up**:
An additional human instruction addressed to a selected existing task. Its
supervision coordinates delivery to the worker rather than treating it as an
unrelated delegation.
