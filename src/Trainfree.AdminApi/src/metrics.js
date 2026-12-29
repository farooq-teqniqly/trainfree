// Domain operation metrics, written to Workers Analytics Engine: one data point per data
// route request. See docs/cloudflare-infrastructure.md for the field layout.

// [path under /api, { HTTP method: action }]. ":id" matches any one segment. A route
// added to index.js without an entry here still records, as "unknown".
const OPERATIONS = [
    ["programs-tree", { GET: "programs_tree.list" }],
    ["programs", { GET: "program.list", POST: "program.create" }],
    ["programs/:id", { PATCH: "program.rename", DELETE: "program.delete" }],
    ["programs/:id/sessions", { GET: "session.list", POST: "session.create" }],
    ["programs/:id/sessions/:id", { PATCH: "session.rename", DELETE: "session.delete" }],
    [
        "programs/:id/sessions/:id/phases",
        { GET: "session_phase.list", POST: "session_phase.create" },
    ],
    ["programs/:id/sessions/:id/phases/:id", { DELETE: "session_phase.delete" }],
    [
        "programs/:id/sessions/:id/phases/:id/exercises",
        { GET: "program_exercise.list", POST: "program_exercise.create" },
    ],
    [
        "programs/:id/sessions/:id/phases/:id/exercises/:id",
        { PATCH: "program_exercise.update", DELETE: "program_exercise.delete" },
    ],
    ["phases", { GET: "phase.list", POST: "phase.create" }],
    ["phases/:id", { PATCH: "phase.rename", DELETE: "phase.delete" }],
    ["exercises", { GET: "exercise.list", POST: "exercise.create" }],
    ["exercises/:id", { PATCH: "exercise.rename", DELETE: "exercise.delete" }],
    [
        "exercises/:id/image",
        {
            GET: "exercise_image.get",
            PUT: "exercise_image.upload",
            DELETE: "exercise_image.delete",
        },
    ],
].map(([path, actions]) => [path.split("/"), actions]);

const OUTCOMES = new Map([
    [400, "invalid"],
    [401, "denied"],
    [403, "denied"],
    [404, "not_found"],
    [409, "conflict"],
    [413, "invalid"],
    [415, "invalid"],
]);

// Returns whether the path is a known route, and the action name for this method on it.
function operationFor(method, segments) {
    const path = segments.slice(1);
    const match = OPERATIONS.find(
        ([pattern]) =>
            pattern.length === path.length &&
            pattern.every((part, index) => part === ":id" || part === path[index]),
    );
    return { isKnownPath: match !== undefined, action: match?.[1][method] ?? "unknown" };
}

function outcomeFor(status) {
    if (status < 400) {
        return "ok";
    }
    return OUTCOMES.get(status) ?? "error";
}

// Telemetry must never alter a response: a missing binding is skipped and a failing
// write is swallowed with a warning.
function writeDataPoint(env, action, outcome, userId, durationMs) {
    try {
        env.METRICS?.writeDataPoint({
            indexes: [action],
            blobs: [action, outcome, userId],
            doubles: [durationMs],
        });
    } catch (err) {
        console.warn("Failed to write metric data point", err);
    }
}

// Runs handle(metricsContext) and records its result. handle sets metricsContext.userId
// once identity resolves, so it is known even when the request then fails or throws. A
// 405 on a known path is not a domain operation and is not recorded; on any other path it
// means nothing matched. An exception is recorded and still propagates.
// Workers clocks advance only on I/O, so the duration mostly reflects waits, not CPU.
export async function measureOperation(request, env, segments, handle) {
    const { isKnownPath, action } = operationFor(request.method, segments);
    const metricsContext = { userId: "" };
    const started = Date.now();
    const record = (outcome) =>
        writeDataPoint(env, action, outcome, metricsContext.userId, Date.now() - started);

    let response;
    try {
        response = await handle(metricsContext);
    } catch (err) {
        record("error");
        throw err;
    }

    if (response.status !== 405) {
        record(outcomeFor(response.status));
    } else if (!isKnownPath) {
        record("not_found");
    }
    return response;
}
