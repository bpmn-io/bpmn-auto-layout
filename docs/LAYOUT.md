# Layout contract

`bpmn-auto-layout` turns semantic BPMN XML into complete BPMN DI. It recursively
lays out process and sub-process scopes, arranges collaboration participants,
routes connections, and emits shapes, edges, and labels. This document defines
the resulting geometry and the algorithm that produces it.

## Core guarantees

Generated process flow moves from left to right. The engine prioritizes:

1. valid geometry: containment and docking are correct, unrelated shapes do not
   overlap, and edges do not pass through unrelated shapes;
2. narrative: the primary path is continuous, branches are distinguishable,
   and exception paths remain separate from normal flow;
3. polish: fewer crossings, bends, long edges, and unused space.

Layout regenerates geometry. It discards existing coordinates, dimensions,
waypoints, and labels; existing DI determines only whether an embedded
sub-process is expanded.

BPMN declaration order breaks ties. The same semantic input therefore produces
byte-identical output.

## Algorithm overview

BPMN is directed, nested, and lane-constrained. The engine uses a constrained
layered layout:

- **ranks** establish left-to-right progress;
- **semantic bands** establish vertical narrative roles;
- **containers** recursively constrain child layouts;
- **orthogonal routing** connects final shape positions.

This is a BPMN-specific layered algorithm, not a generic graph layout followed
by BPMN patches.

```mermaid
flowchart LR
    A["Parse, validate, and select root"] --> B["Recursively lay out process scopes"]
    B --> C["Assemble collaboration, when present"]
    C --> D["Normalize and finalize connections"]
    D --> E["Emit BPMN DI and labels"]
```

Within each process scope, the engine analyzes cycles and narrative structure,
places flow nodes and containers, routes sequence flows, and then places
artifacts and groups. A collaboration composes those completed process layouts,
orders and aligns their participants, routes message flows, and may replay
primary-path combinations against the complete collaboration geometry. It
considers at most 32 replay candidates across at most five decisions. Replay
candidates are finalized before scoring; when cleanup creates a crossing at a
removed collinear waypoint on exactly one sequence flow, that candidate may
reroute only that flow through one south-docked local U channel. A failed or
non-improving reroute is discarded, leaving the candidate and default layout
unchanged. A candidate may trade one crossing for at least three fewer bends
only when its container footprint, total footprint, and route length do not
increase.

The layout state for each process, sub-process, or collaboration scope contains
shape bounds, edge waypoints, and child layouts. Its fields have one-way
ownership:

| Field | Owner | Meaning |
| --- | --- | --- |
| `scope` | scope extraction | The semantic BPMN scope represented by this layout. |
| `children` | recursive scope layout | Independently laid-out child scopes. |
| `shapes` | placement and container stages; message-routing fixed point | Bounds for elements on this scope's plane. |
| `edges` | routing and connection finalization | Waypoints for connections on this scope's plane. |
| `emitInParent` | container placement | Whether a child scope's geometry is included on its parent's plane. |

Semantic policy produces placement decisions without mutating geometry.
Placement writes initial shape bounds, routing writes provisional edge
waypoints, and adaptive placement may commit a strictly better rerouted
candidate. The message-routing fixed point may enlarge resizable participant bounds.
Connection finalization may repair only edge waypoints. External-label layout
then computes label bounds from finalized plane geometry. Diagram generation
reads that complete geometry without changing it and creates all BPMN DI.

## Input and validation

[`layoutProcess`](../lib/index.ts) parses XML with `bpmn-moddle`, selects a
collaboration when one exists or otherwise the first process, removes existing
diagrams, generates new geometry, and resolves with `{ xml, warnings }`.

The engine rejects input when valid geometry would be misleading or undefined.
[`LayoutError`](../lib/LayoutError.ts) provides stable codes for:

- invalid or cross-scope sequence flows;
- invalid message-flow endpoints;
- invalid boundary-event hosts;
- incompatible lane membership;
- invalid link-event pairs;
- invalid participant process references;
- unsupported visual elements;
- collaborations without at least one participant that references a process;
- routes that cannot avoid unrelated shapes;
- artifact or external-label searches that cannot find collision-free geometry.

Non-fatal omissions produce [`LayoutWarning`](../lib/LayoutWarning.ts)
instances. After DI emission, the engine checks every supported visual shape and
connection across generated planes. `DI_NOT_CREATED` reports a semantic element
without an emitted shape or edge. `GROUP_MEMBERS_NOT_FOUND` reports a group
whose category value has no visible explicitly referenced members.

An empty definitions document remains valid and receives no invented process.

## Recursive scope layout

Each process and sub-process is laid out independently. `layoutProcessScope`
separates:

- ordinary flow nodes and sequence flows;
- boundary events and their handlers;
- event sub-processes;
- artifacts and associations.

Every extracted process flow node or artifact receives a working record with
its BPMN element, declaration index, default size, boundary/artifact
classification, expansion state, optional child layout, and eventual bounds.
Sub-process contents are laid out before their parent.

Expanded sub-processes contain their child geometry on the parent plane.
Collapsed sub-processes remain one parent-level activity and receive a separate
plane for their child process.

## Semantic policy

### Components and starts

Weakly connected components include ordinary sequence flows and boundary
handlers. The main spine grows from a replayed seed (see
[Spine seed, source bands, and stack order](#spine-seed-source-bands-and-stack-order)). Every other
component starts at:

1. its earliest declared start event;
2. otherwise its earliest node without an incoming sequence flow;
3. otherwise its earliest declared node.

Normal disconnected components are laid out independently and stacked
vertically by their source roots' stable IDs. A paired link throw/catch
constrains the throw-side component to precede the catch continuation.
Declaration order does not affect this stack; stable IDs break otherwise equal
component-order ties.

### Primary path

The primary path, or spine, is selected one edge at a time:

1. prefer an edge whose target can reach an end event;
2. among eligible edges, prefer the BPMN default flow;
3. otherwise prefer a gateway continuation that contains an upstream feedback
   return;
4. otherwise use declaration order.

This prevents a dead-end alternative from becoming the main narrative merely
because it was declared first. The selected edge and deterministic
single-outgoing continuations are marked straight and routed before alternatives.
At later gateway splits, a unique branch that reconnects to the established
spine is also marked straight before applying the ordinary default-flow
tie-breaker. Independently originating paths therefore merge into the main
narrative without forcing their rejoining branch into an outer band.

The initial primary edge of every gateway split, and of any other split whose
alternatives reconverge, is a candidate rather than a permanent visual
decision; all gateway types receive the same treatment.
The layout replays each eligible outgoing edge in an isolated candidate,
rebuilding semantic policy, ranks, placement, and routing. Decisions are
visited by gateway rank, then gateway ID, and their edges by ID. Edges are
replayed in a canonical order, so XML declaration order does not decide which
option is evaluated or kept. Each decision ranks all evaluated options,
including the current edge:

1. options with the fewest visual defects (hard defects, feedback approach
   defects, shared flow segments, then crossings) remain;
2. among them, an option at least as good in semantic spine-load balance and
   bends, and strictly better in one, dominates; dominated options are dropped;
3. the remaining options are ordered by footprint, bends, route length, then
   the full geometry score, then edge ID.

The replay uses at most 16 candidates per scope. Thus neither declaration order
nor a default-flow preference retains an inferior complete geometry. When two
branches are semantically equivalent, such as a work branch and a direct skip
to the same join, geometry rather than declaration order decides which stays on
the spine.

When unobstructed, a spine edge is one horizontal segment from the source's
right center to the target's left center.

### Spine seed, source bands, and stack order

Three further choices are decided by replay rather than declaration order, using
the same ranking as primary-path decisions with stable IDs breaking only exact
score ties:

- **Spine seed.** When a scope has two to six start events, or no start event
  and two to six nodes without an incoming sequence flow, each candidate seeds
  the main spine in a full replay that also optimizes its own source bands,
  stack order, and primary paths. Outside that range the earliest declared
  start seeds the spine.
- **Source bands.** A component's later sources (see
  [Semantic bands](#semantic-bands)) either share the band of the nearest node
  their path merges into, or reserve a band below or above it. Up to two
  sources are searched jointly in all nine combinations; up to eight are
  searched one at a time by ID. Beyond that bound they share the merge band.
- **Stack order.** Graph nodes sharing a component, rank, and band stack
  vertically, and the first takes the band position. Each such stack of two to
  four nodes is replayed in every order. Stacks are visited by rank, band, and
  member IDs; when the joint product of all stacks has at most 24 orders it is
  searched jointly, otherwise one stack at a time.

Replays stop before event sub-processes, artifacts, and groups are placed, so
options are compared at the same point as the current layout and the selected
replay is finished exactly once.

### Semantic bands

Band `0` is the spine. Other bands encode branch meaning:

- alternatives without a default alternate below, above, farther below, and
  farther above;
- alternatives to a default flow fan to one side;
- alternatives whose paths return to ancestors of their split form one
  feedback region on the same side of the spine;
- feedback alternatives returning to their owning split stay inside upstream
  returns; below a nested split, the farthest upstream return continues
  straight while nearer upstream returns occupy successive outer rows;
- alternatives from an off-spine gateway fan farther away from the spine;
- error handlers occupy lower bands;
- escalation handlers occupy upper bands;
- paired link events align the catch continuation with the throw until that
  continuation rejoins other flow.

A band reservation includes the ranks over which its path exists. Disjoint
paths may reuse a physical band; overlapping narratives may not.

Band assignment does not use declaration order. Unless a feedback region
dictates the order, alternatives leaving one split are ordered by how many
nodes they reach, largest first; target and flow IDs break equal-size ties.
When no straight edge exists, the largest alternative continues in the
split's band. Source nodes start band assignment with the spine seed first,
then in the same reach-first, ID order. The first source of each component
starts in band `0`; each later source starts its path in a replayed band
beside or at the band of the nearest already-placed node it merges into (see
[Source bands](#spine-seed-source-bands-and-stack-order)).

Boundary events stay attached to their host. Escalation events use the top host
edge and other boundary events use the bottom edge. Events sharing a host side
are ordered by their handlers' outward destination distance, longest first;
declaration order breaks equal-distance ties. Handler flows leave through the
outside-facing side and never enter the host interior.

Named events attached to the top edge receive an explicit external label above
the event and beside the handler exit, opposite its first horizontal direction.

## Cycles, ranks, and coordinates

`markBackEdges` performs a deterministic depth-first traversal from semantic
starts. The cycle graph includes ordinary sequence flows and an implicit edge
from each boundary-event host into its handler path. Edges that close a cycle
are temporarily excluded from rank assignment and later routed as feedback
edges.

`assignRanks` computes longest-path ranks over the remaining DAG. Boundary
handlers participate in a bounded fixed-point pass so their targets cannot
precede their hosts.

Rank assignment applies three BPMN-specific refinements:

- Detached, non-cyclic alternatives may reserve a horizontal bay before the
  spine continues. Boundary-handler paths reserve their complete single-lane
  span, allowing nearby alternatives to reuse bands.
- A boundary handler with a reserved bay claims the closest available band
  before a gateway alternative on the same side of the spine.
- Nested joins of the same gateway type may share a rank and connect vertically.
  Different gateway types retain a forward step.

Each rank becomes an x-position. Its width is the widest node in that rank.
Each semantic band becomes a y-position. Nodes sharing a rank and band are
separated in the replayed stack order, falling back to declaration order for
stacks outside the replay bound. When tall shapes in different bands overlap at
one rank, band `0` keeps its position and outer-band shapes move farther from
the spine.

Semantic analysis compacts non-overlapping band intervals before any bounds are
created. Shape placement then proceeds in this order:

1. create initial coordinates from ranks and compacted bands;
2. clear boundary-handler exits;
3. separate same-rank shape overlaps inside each component;
4. pack disconnected components;
5. apply lane membership;
6. dock boundary events.

Geometry uses these base constants:

| Constraint | Value |
| --- | ---: |
| Horizontal gap | 100 px |
| Vertical gap | 80 px |
| Compact feedback-region vertical gap | 30 px |
| Outer shape margin | 80 px |
| Expanded sub-process padding | 40 px |
| Named expanded sub-process title band | 28 px |
| Group padding | 40 px |
| Routing margin | 20 px |
| Participant header width | 30 px |
| Lane content padding | 40 px |

Layout may add space for containers and routing. Feedback regions use their
dedicated compact gap; other placement does not reduce these gaps.
Bounds and waypoints are normalized to integers before DI emission.

## Ad-hoc sub-processes

Ad-hoc semantics do not impose an execution order on disconnected children.
Using the normal vertical component stack would therefore create long, sparse
containers.

The ad-hoc policy compacts without reading labels or authored coordinates:

- for a split whose branches reconverge, normal primary-path semantics choose
  the horizontal continuation while alternate paths use reduced rank weights
  and vertical space;
- disconnected components are packed in two dimensions toward a square
  footprint;
- component footprints include routing gaps, so packing does not create a shape
  arrangement the router cannot use.

Connected components still preserve their sequence-flow order.

## Containers, lanes, and artifacts

### Sub-processes

An expanded embedded sub-process is sized around its child layout with the
configured padding and a minimum size of 140 x 120 px. A named sub-process
reserves the fixed title band inside its top padding; multiline titles do not
enlarge it.

If an external label has no close preferred position other than that title
band, the complete child layout moves down by its height so the label can remain
adjacent to its owner. Parent sequence flows dock at the sub-process perimeter;
child flows remain inside.

A collapsed sub-process uses normal activity dimensions in its parent. Its child
plane is normalized independently and has no coordinate relationship to the
collapsed parent shape.

Event sub-processes are placed after normal flow so they do not claim a normal
rank or band.

### Lanes

Lanes are horizontal and may be nested. A node occupies its unique deepest
lane. Redundant membership in an ancestor lane is valid; membership in
incomparable lanes is not.

Nodes retain their semantic rows inside lanes, and lane bounds expand to contain
them. Sequence flows may cross any number of sibling lanes. Lane regions are
traversable; flow-node shapes in intervening lanes remain routing obstacles.

### Artifacts

Text annotations and data references are decorations: they never influence
ranks, semantic bands, or flow-node placement. Process and sub-process artifacts
are placed after sequence flows; collaboration artifacts are placed after
message flows. Core connections treat artifacts as transparent routing geometry.

#### Placement rules

- Artifacts with more associations are placed first, followed by larger
  artifacts and then declaration order.
- Candidates avoid flow-node shapes, routes already present on the plane,
  previously placed artifacts, boundary-handler exits, and participant headers.
- An artifact must be wholly inside or wholly outside each sub-process, lane, and
  participant; it may not straddle a container boundary.
- Artifacts emitted on the same BPMN plane share one collision domain, including
  artifacts from visible expanded child scopes.
- Associations are routed only after both endpoint bounds are available.
  Parent- and collaboration-scope artifacts may therefore connect to visible
  elements inside expanded sub-processes or participant processes.

#### Text annotations

Annotation sizes come from deterministic word wrapping over bounded candidate
widths. Placement searches above, below, left, and right of the owner and slides
along those sides when blocked. It prefers a short direct association, then a
readable aspect ratio, fewer crossings, less diagram expansion, and proximity
to the preferred side.

Annotations may sit outside their owner's container, but never across its
boundary. Process annotations attached to message endpoints reserve the future
vertical message-flow approach. In collaborations they prefer participant sides
that do not expand participant rows. A collaboration annotation associated with
a single participant instead prefers a centered position above or below it.
Participant sizing ignores exterior annotations, while participant spacing
still includes their footprint.

#### Data references

Data object and data store references retain their standard dimensions and
receive candidates around every distinct owner. Their placement minimizes, in
order, flow crossings, insufficient shape clearance, missing owner alignment,
association bends, and owner-balanced route length. Repeated read/write
associations therefore do not pull a reference toward only one owner.

Data object references remain inside their owner's lane. Their associations,
and data store associations, use clear orthogonal routes with normal endpoint
legs. Repeated associations receive distributed docking points rather than
overlapping one another.

#### Groups

Groups are placed after artifacts and routing. Membership is explicit: a node
or connection belongs to a group when its `categoryValueRef` contains the
group's category value. Group bounds are the union of member shape bounds and
member connection waypoints, expanded by the configured group padding.

Groups are transparent to routing and hard overlap metrics. Their category
value is shown as an external label above the group. Groups without visible
explicit members remain semantic-only and are omitted; authored group DI is not
used to infer membership.

## Sequence-flow routing

Sequence-flow routing starts only after ordinary flow-node, lane, boundary-event,
and expanded-child coordinates used by sequence flows are final. Event
sub-process containers, artifacts, and groups are placed later because they do
not participate in parent-scope sequence-flow routing.

Spine edges and other marked straight continuations are routed first, followed
by cross-band gateway branches, other detours, and feedback edges. Cross-band
gateway branches claim their constrained top or bottom channels before same-band
detours choose an outer depth. Later edges treat accepted routes as allocated
geometry.

Ports follow semantics:

- a forward flow whose source and target centers align vertically takes the
  straight segment between their facing sides whenever it is clear, before any
  branch, cross-band, or detour template is tried;
- same-band forward flows leave right and enter left;
- cross-band gateway branches leave through the top or bottom;
- joins may enter vertically;
- boundary handlers leave through the outside-facing side;
- self-loops route locally around their source;
- feedback and shape-spanning forward edges use nested outer channels;
- U-routed edges try the opposite local side, with matching endpoint ports,
  before escalating when their preferred side is blocked. Nested routes retain
  the bottom-side channel order. For an isolated gateway default flow, both
  local sides are compared at the same constraint level; the shorter route wins
  and equal routes use the top channel as the deterministic tie-break. Local
  and inner-feedback U-channels include their configured clearance around
  unrelated shapes.

The boundary-event placement order described above creates nested vertical exits
without weaving.

The router escalates from the simplest candidate to the most general:

```mermaid
flowchart LR
    A["Direct segment"] -->|blocked| B["Semantic bend template"]
    B -->|blocked| C["Local U-bypass"]
    C -->|blocked| D["Rectilinear visibility graph"]
    D -->|blocked| E["Outer or perimeter route"]
    E -->|none legal| F["ROUTING_FAILED"]
```

The rectilinear visibility fallback generates deterministic north, east, south,
and west dock candidates for both endpoints. Candidate pairs retain preferred,
adjacent, and opposite-side penalties and are searched on one shared graph.
Endpoint shapes remain active obstacles; only each pair's outward dock sections
receive their corresponding endpoint exemption.

The graph uses x- and y-coordinates derived from endpoint ports, shape margins,
and outer bounds. It includes obstacle projection lines and only the endpoint
intersections required by legal dock pairs. Adjacent visible points form a
sparse rectilinear graph. Direction-aware Dijkstra searches are grouped by
source dock, so one traversal serves every target dock and turn penalties count
actual bends. Grid construction is capped at 4,096 candidate points. Above that
bound the router skips directly to its bounded outer and perimeter fallbacks.

A segment is legal when it:

- does not enter an unrelated shape;
- does not properly cross an allocated edge;
- does not create a forbidden positive-length overlap.

Hand-built U-route candidates declare contiguous source-dock, connector,
channel, and target-dock sections. The BPMN routing policy translates those
roles into numerical constraints: channels receive their configured positive
shape clearance, connectors and docks retain normal collision tolerance, and
endpoint exemptions apply only to the corresponding dock. A channel approaching
an endpoint uses normal collision treatment for that endpoint while retaining
full clearance from every unrelated shape. This lets one router validate the
whole candidate without clearance-specific router instances or manual
subsegment checks.

Visibility candidates are scored deterministically by allocation crossings,
semantic dock penalty, perimeter expansion, bends, route length, and stable
pair order. Routing first searches against already allocated sequence flows,
then relaxes only that allocation constraint if no candidate exists. The
selected geometry is already endpoint-legal and does not depend on finalization
to replace its dock or route topology.

Semantic policy supplies the route's BPMN intent. Candidate-local constraints
such as forced docks or adaptive feedback routing are supplied separately, so
post-layout optimization cannot alter semantic policy while evaluating a
candidate. Full layout routing and selected-flow rerouting use the same route
executor; their only difference is the initial set of already allocated edges.

Shared endpoints, endpoint touches, and intentional shared endpoint channels
are not proper crossings. Forward sequence flows may share a line only as a
short endpoint stub: first segments fanning out of the same docking point, or
final segments merging into the same docking point, reaching at most two layout
gaps (the adjacent row or column). Any other same-direction collinear overlap
between sequence flows is a shared flow segment, which candidate scoring ranks
as a visual defect before crossings.

Feedback continuations from an intermediate catch event first attempt a
source-facing horizontal rejoin when their gateway target is upstream and the
resulting L-route is clear. This avoids expanding an event continuation into an
outer channel solely because it closes a cycle. Feedback from a compact return
region otherwise evaluates outer routes from each source side. A source above
its return target prefers an upper channel; a source below prefers a lower
channel. Exposure to the shape-field boundary then wins before footprint,
bends, and route length. East lead-ins remain available when the direct
vertical dock is blocked. Feedback edges returning to the same target
may share their outer and target channels without counting as shared flow
segments. When one region returns to multiple
spine ancestors, returns to the owning split share the nearest clear channel
above that split. Returns to upstream ancestors use collision-separated
channels below the feedback region.

## Adaptive flow-node placement

Baseline routing is followed by a bounded place-route-score-adjust stage.
Semantic analysis exposes structured feedback regions whose branches return to
an ancestor of their split. Nested regions are children of the smallest
containing feedback branch; sequential regions remain independent. Geometrically
backward sequence flows that are not part of those semantic regions contribute
synthetic single-return regions derived from the graph path between target and
source.

Search first considers mirroring coherent semantic feedback regions across the
split's horizontal spine. A mirror is accepted only when semantic spine-load
imbalance strictly improves. Alignment search then preserves the selected side
while considering return-source, whole-branch, and branch-entry rank or band
alignment. It also considers moving an inbound arm or direct-return corridor
around blocking shapes. Bounded pairwise moves may combine complementary
operations; entry-clearance moves are support operations and are never evaluated
alone.

A moved branch includes its flow nodes, attached boundary events, and emitted
expanded-child geometry. Candidates that would move a node outside its original
lane or participant are not generated.

Every candidate owns cloned bounds, child layouts, and waypoints. The complete
sequence-flow set is rerouted against those cloned bounds before scoring. Scores
are compared lexicographically:

1. shape overlaps;
2. edge-shape intersections;
3. detached or wrong-way dockings;
4. non-orthogonal or backtracking routes;
5. opposing collinear edge overlaps;
6. feedback target-approach defects;
7. shared flow segments;
8. crossings;
9. unequal non-spine shape load above and below the semantic spine;
10. expanded-container footprint area;
11. footprint area;
12. bends;
13. route length plus node displacement;
14. total node displacement.

A candidate is rejected if any hard-defect count exceeds the baseline. Mirror
search additionally requires improved non-spine load balance. Alignment
candidates are evaluated round-robin across regions so a complex early region
cannot consume the full budget. Search visits regions in descending footprint
order for at most two passes, evaluates at most 48 candidates, and caps work at
1,200 routed-edge evaluations. It uses no wall-clock deadline. A final candidate
is committed only when it strictly improves the score without increasing total
bends or raw routed length over the baseline; otherwise the baseline bounds and
routes remain unchanged. Committing copies coordinates into the existing bounds
objects so placement records and layout state retain shared references.
Both feedback and junction optimizers use the same candidate evaluator: a
routing failure rejects the candidate, while a successful reroute produces one
shared layout score before optimizer-specific acceptance rules apply.

After adaptive feedback placement, mixed event-based gateways with exactly two
incoming and two outgoing sequence flows undergo bounded junction optimization.
The optimizer enumerates unique side assignments and facing dock pairs. It
first reroutes fixed-position assignments, then may rotate bounded linear arms
as rigid groups around the gateway. A candidate moves at most five arm nodes,
carries their attached boundary events, and remains inside the original lane
and participant. The local score counts bends in a unique continuation from an
outgoing arm, so a direct incident edge cannot hide a detour immediately after
the junction.

Candidates must reduce incident connections that dock on a side pointing away
from their neighboring node. They must also improve the global score without
increasing hard defects, total bends, or raw routed length. Junction scoring
prefers fewer wrong-way approaches, then fewer incident bends. Assignments that
keep each incoming or outgoing pair on adjacent rather than opposing sides are
preferred, followed by less movement and lower global route complexity. At
most 96 junction candidates are evaluated per process scope. Arm candidates
first reroute every sequence flow incident to a moved node; a complete reroute
is used only when unchanged surrounding routes prevent that incremental
candidate from satisfying the global safety gates.

## Collaborations and message flows

### Participant sizing

Every participant with a process reference contains an independently laid-out
process. Its pool is sized around that process. Participants without process
content are positioned and minimally sized from message-flow anchors, whether
they have an empty process or no process reference. An empty process-backed pool
keeps its alignment when all anchors already fit with header clearance.

For process participants without lanes, the participant header precedes the
normal process-content padding without consuming it. Lane-backed participants
start their lane tiles after the header and use the configured lane padding.

### Ordering and alignment

Vertical participant order follows message-flow relationships:

- up to eight participants use exhaustive permutation search;
- larger collaborations use deterministic greedy insertion followed by
  remove-and-reinsert refinement.

With one process-backed participant, connected black-box pools first prefer
adjacency and then shorter, straighter message travel. With multiple
process-backed participants, connected rows also prefer less vertical
separation.

The largest process footprint anchors horizontal alignment. Other process
layouts may translate as a unit to align endpoint centers or usable participant
edge intervals. Candidate positions are scored using fully rerouted message
geometry: crossings, bends, longest route, total distance, and displacement.
Large collaborations prioritize bends before crossings; smaller ones use
crossings first. Single-process collaborations keep their process position.

Disconnected message-flow components are translated to a common left edge.
Consecutive black-box participants may share a row when they retain the normal
horizontal gap; process-backed participants always occupy an exclusive row.

After message routing and artifact placement, collaborations with two to four
process-backed participants and three eligible primary-path decisions (any
gateway, or another split whose alternatives reconverge) replay up
to 32 stable combinations across at most five gateways. This initial
collaboration-wide search is reserved for coupled decisions where process-local
selection is least reliable and full replay remains bounded. Each replay
disables nested optimization and rebuilds every participant plus its message
flows. The complete score includes emitted process geometry and collaboration
message flows after connection docking finalization, rejects new hard defects,
and limits aggregate
participant-and-lane footprint growth to 10%. A candidate also cannot increase
bends by more than 10%, with four additional bends allowed for small layouts.
Only a strict improvement before the route-length tie-break replaces the
assembled baseline, so negligible path shortening does not churn otherwise
equivalent DI.

### Message routing

Message flows are generated when both endpoints resolve to visible layout
geometry. An endpoint inside a collapsed sub-process resolves to its nearest
visible collapsed ancestor. Opposing directions receive stable channel offsets.
Adjacent pools use their shared gutter; non-adjacent pools may use an outside
channel. Large collaborations also consider endpoint-aligned corridors and the
sides of intervening pools before either diagram exterior.

Routes avoid process-node obstacles. Horizontal segments claim exclusive
y-channels; perpendicular vertical segments may cross them without forming a
junction.

Empty pool sizing and message routing form a fixed point:

```mermaid
flowchart LR
    A["Route message flows"] --> B["Inspect participant-side docks"]
    B --> C{"Every dock inside its pool?"}
    C -->|yes| D["Finish"]
    C -->|no| E["Expand affected empty pools"]
    E --> A
```

Participant docks remain inside their pool while routing. Empty pools expand
around uncovered docks and reroute until every dock fits.

## Connection finalization and diagram generation

The layout is translated so its minimum shape extents begin at the outer shape
margin. Edge waypoints move by the same offset and may occupy that routing
space. [`FinalizeConnections`](../lib/layout/connections/FinalizeConnections.ts)
then finalizes connection geometry. [`DiagramGeneration`](../lib/layout/DiagramGeneration.ts)
computes external-label bounds for every independent plane before
creating any BPMN DI.

Expanded child layouts are emitted on their parent plane. Collapsed sub-process
children are normalized and emitted recursively on separate planes. Diagram
generation owns that traversal and returns the complete diagram collection.

### Docking repair

Before serialization, finalization enforces these endpoint contracts:

- Endpoint segments leave and enter through an unambiguous shape side. Tangent
  segments are redirected, interior waypoints are removed, and a short dogleg
  preserves an outward approach when needed.
- Corner dockings move one routing margin inward along the intended side.
- Boundary handlers leave the event's top or bottom center through a vertical
  stub and approach their target through a facing side.
- Clear three-point sequence-flow elbows are centered on shape sides.
  Obstructed cross-band elbows try the facing gap, transposed sides, and then
  global routing.

Crossing-free candidates are preferred, but an unavoidable edge crossing never
permits ambiguous corner docking.

### External labels

Named events, gateways, data references, sequence flows, message flows, and
groups receive external label bounds after connection finalization and before
BPMN DI creation. Label width is estimated from wrapped text and capped at 90 px.

- Shape labels try below, above, left, and right; group labels try above first.
- Horizontal connection labels try above then below; vertical labels try right
  then left.
- Unique portions near a connection's center are tried before shared trunks.
- Candidates avoid shapes, connection interiors, other labels, participant
  headers, sub-process title areas, and container borders. Their direct visual
  attachment to the owner must also remain clear.

If preferred positions are occupied, a bounded expanding search chooses the
nearest clear fallback without changing connection routes. Unknown visual
elements never receive task-sized fallback geometry.

## Execution architecture

The [`layout` entrypoint](../lib/layout/index.ts) owns parsing and root
selection, delegating process scopes to [`process`](../lib/layout/process/index.ts)
and collaborations to [`collaboration`](../lib/layout/collaboration/index.ts).
It passes the complete layout tree to the deep
[`DiagramGeneration`](../lib/layout/DiagramGeneration.ts) module,
which owns normalization, finalization, external labels, plane traversal, and
DI output behind one interface. Process and collaboration entrypoints build
their contexts and run private immutable phase lists. Nested process scopes
re-enter the same fixed lifecycle.

### Process pipeline

```text
extractElements
→ layoutChildScopes
→ validateScope
→ analyzeSemantics
→ placeFlowNodes
→ placeExpandedChildren
→ routeSequenceFlows
→ optimizeFlowNodeLayout
→ optimizeEventBasedGatewayJunctions
→ optimizeSpineSeed
→ optimizeSourceSides
→ optimizeStackOrder
→ optimizePrimaryPaths
→ placeEventSubProcesses
→ placeArtifacts
→ placeGroups
```

Each step receives and returns one context containing the scope and recursive
options, extracted elements, graph and semantic state, mutable placement
records, layout state, and warnings. Extraction initializes elements and
placement; semantic analysis replaces graph and policy state without writing
geometry. Placement writes initial shape bounds, routing writes provisional
edge waypoints, adaptive placement and junction optimization may commit
rerouted candidates, and nested scopes re-enter the process entrypoint through
a private callback. The seed, source-band, stack-order, and primary-path steps replay the
scope through that callback without the final three placement steps and
commit the selected replay.

### Collaboration pipeline

```text
validateCollaboration
→ layoutParticipants
→ layoutParticipantGeometry
→ routeMessageFlows
→ placeArtifacts
```

The collaboration context tracks participant layouts, geometry, routing, and
warnings. Participant geometry owns ordering, sizing, horizontal alignment, and
row placement behind one phase. Message routing may expand resizable participant
bounds until every participant-side dock fits.

Reusable context contracts live in
[`Types.ts`](../lib/layout/Types.ts). Runtime modules reference them through
type-only imports.

Process, collaboration, artifact, and connection-finalization routing reuse the
shared orthogonal search where their geometric contracts match. BPMN endpoint
and shared-channel semantics remain in its adapter.

### Decomposition standard

Entrypoints and major domain operations read top-down as named phases or
decisions. Independently meaningful classification, preparation, candidate
generation, validation, scoring, fallback, and application steps are extracted.

Decomposition follows concepts rather than line counts. Cohesive graph-search,
route-scoring, and candidate-construction kernels remain intact when splitting
would obscure shared invariants. Generic utility modules and wrapper-only
modules are avoided.

Focused specs use the implementation concept's name and protect boundaries that
snapshots do not explain. Snapshot fixtures remain the integration contract for
complete generated geometry.

## Implementation map

| Concern | Main implementation |
| --- | --- |
| Layout engine entrypoint | [`layout/index.ts`](../lib/layout/index.ts) |
| Process pipeline and stages | [`process/`](../lib/layout/process) |
| Collaboration pipeline and geometry | [`collaboration/`](../lib/layout/collaboration) |
| Spine, components, bands, cycles, and ranks | [`process/semantics/`](../lib/layout/process/semantics) |
| Coordinates, component packing, and boundary events | [`process/placement/ShapePlacement.ts`](../lib/layout/process/placement/ShapePlacement.ts) |
| Lane membership, measurement, and placement | [`process/placement/LanePlacement.ts`](../lib/layout/process/placement/LanePlacement.ts) |
| Participant container bounds and expanded sub-processes | [`process/placement/ParticipantBounds.ts`](../lib/layout/process/placement/ParticipantBounds.ts), [`process/placement/ExpandedSubProcess.ts`](../lib/layout/process/placement/ExpandedSubProcess.ts) |
| Sequence-flow routing | [`process/routing/`](../lib/layout/process/routing) |
| Shared orthogonal search and BPMN routing adapter | [`routing/`](../lib/layout/routing) |
| Artifact context and ownership | [`artifacts/Context.ts`](../lib/layout/artifacts/Context.ts), [`artifacts/Ownership.ts`](../lib/layout/artifacts/Ownership.ts) |
| Artifact placement and candidate generation | [`artifacts/Placement.ts`](../lib/layout/artifacts/Placement.ts), [`artifacts/PlacementCandidates.ts`](../lib/layout/artifacts/PlacementCandidates.ts) |
| Artifact obstacle and association routing | [`artifacts/ObstacleRoutes.ts`](../lib/layout/artifacts/ObstacleRoutes.ts), [`artifacts/AssociationRouting.ts`](../lib/layout/artifacts/AssociationRouting.ts) |
| Explicit group bounds | [`groups/LayoutGroups.ts`](../lib/layout/groups/LayoutGroups.ts) |
| External label placement | [`labels/`](../lib/layout/labels) |
| Layout state and geometry | [`geometry/`](../lib/layout/geometry) |
| BPMN predicates | [`bpmn/`](../lib/layout/bpmn) |
| Final connection docking | [`connections/`](../lib/layout/connections) |
| Diagram generation and DI output | [`DiagramGeneration.ts`](../lib/layout/DiagramGeneration.ts) |

## Maintaining the contract

For an intentional behavior change:

1. update the focused spec or a minimal [`LayoutSpec.ts`](../test/LayoutSpec.ts)
   [fixture](../test/fixtures);
2. inspect snapshots and corpus metrics as described in
   [`test/README.md`](../test/README.md);
3. update this document when the rule or mechanism changes.

Snapshots record exact geometry; metrics expose quality trends. Wrong-way
docking, non-orthogonal connections, and avoidable bends (a bent sequence flow
whose aligned endpoints have a clear straight segment) must remain zero across
the fixture corpus. Review visual changes before accepting them.
