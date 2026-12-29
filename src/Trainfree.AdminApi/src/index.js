import { createProgram, deleteProgram, listPrograms, renameProgram } from "./programs.js";
import {
    createSession,
    deleteSession,
    listSessions,
    programExists,
    renameSession,
} from "./sessions.js";
import {
    createPhase,
    deletePhase,
    listPhases,
    phaseExists,
    renamePhase,
} from "./phases.js";
import {
    createSessionPhase,
    deleteSessionPhase,
    listSessionPhases,
    sessionExists,
} from "./session-phases.js";
import {
    createExercise,
    deleteExercise,
    deleteExerciseImage,
    exerciseExists,
    getExerciseImage,
    listExercises,
    renameExercise,
    setExerciseImage,
} from "./exercises.js";
import {
    createProgramExercise,
    deleteProgramExercise,
    getProgramExerciseType,
    listProgramExercises,
    programExerciseSessionPhaseExists,
    updateProgramExercise,
} from "./program-exercises.js";
import { listProgramsTree } from "./programs-tree.js";
import { checkIdentity, isAdministrator } from "./identity.js";
import {
    validateCreateProgramExercise,
    validateExerciseName,
    validatePhaseName,
    validateProgramName,
    validateSessionName,
    validateUpdateProgramExercise,
} from "./validation.js";
import {
    DuplicateNameError,
    ExerciseInUseError,
    PhaseInUseError,
    SessionNotFoundError,
    SessionPhaseInvalidPhaseError,
} from "./errors.js";
import {
    MAX_IMAGE_BYTES,
    supportedImageType,
    unsupportedTypeRejection,
    validateImage,
} from "./image-validation.js";
import { versionStamp } from "./version.js";
import { measureOperation } from "./metrics.js";

// The Worker and Blazor client are the same origin in production ([assets] + main share
// one deployment), so no request there ever carries a cross-origin Origin header and
// these headers are never needed. Locally, Blazor's dev server and `wrangler dev` run on
// different ports -- without CORS the browser silently blocks every fetch from the admin
// UI. Scoped to that one known dev origin rather than "*", so production never ships a
// blanket allow-any-origin policy for what CLAUDE.md documents as a single-origin app.
const DEV_ORIGIN = "http://localhost:5280";

function corsHeadersFor(request) {
    const origin = request.headers.get("Origin");
    if (origin !== DEV_ORIGIN) {
        return null;
    }

    return {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "content-type",
    };
}

function withCors(response, request) {
    const corsHeaders = corsHeadersFor(request);
    if (!corsHeaders) {
        return response;
    }

    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(corsHeaders)) {
        headers.set(key, value);
    }
    return new Response(response.body, { status: response.status, headers });
}

function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
    });
}

function handleVersion(request, env) {
    if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405 });
    }

    // no-store, not just no-cache: this response is the one thing that must never be
    // answered from any cache, or the staleness check would itself go stale.
    const response = jsonResponse(versionStamp(env));
    response.headers.set("cache-control", "no-store");
    return response;
}

// Runs the identity enforcement check for every data endpoint except GET /api/me
// (see handleMe): on ok:false, relays that status verbatim with no body; on ok:true with
// a non-Administrator identity, synthesizes AdminApi's own 403 (distinct from
// the identity service's own 401/403, which are never folded into this one -- see spec's
// "Non-Administrator identities are rejected with 403"). Returns the resolved identity
// so route handlers that need it (e.g. createProgram's owner) don't re-check.
async function enforceAdministrator(request, env, metricsContext) {
    const result = await enforceAuthenticated(request, env, metricsContext);
    if (result.response) {
        return result;
    }
    if (!isAdministrator(result.identity)) {
        return { response: jsonResponse({ error: "forbidden" }, 403) };
    }
    return { identity: result.identity };
}

// Same as enforceAdministrator but admits any provisioned identity. Only for routes the
// spec deliberately opens to the User role (GET /api/exercises/:id/image); the identity
// service's own 401/403 are still relayed verbatim.
// metricsContext, when given, receives the resolved userId for metrics.
async function enforceAuthenticated(request, env, metricsContext) {
    const result = await checkIdentity(request, env);
    if (!result.ok) {
        return { response: new Response(null, { status: result.status }) };
    }
    if (metricsContext) {
        metricsContext.userId = result.identity.userId;
    }
    return { identity: result.identity };
}

async function handleMe(request, env) {
    if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405 });
    }

    const result = await checkIdentity(request, env);
    if (!result.ok) {
        return new Response(null, { status: result.status });
    }

    // no-store: this is per-caller identity data, and an intermediary caching a JSON
    // response by URL alone (ignoring the Cookie it varied on) could serve one
    // caller's email/role to another.
    const response = jsonResponse({ email: result.identity.email, role: result.identity.role });
    response.headers.set("cache-control", "no-store");
    return response;
}

async function handleProgramsTree(request, db) {
    if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405 });
    }

    return jsonResponse(await listProgramsTree(db));
}

async function handleProgramsCollection(request, db, userId) {
    if (request.method === "GET") {
        return jsonResponse(await listPrograms(db));
    }

    if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const validation = validateProgramName(body.name);
        if (!validation.valid) {
            return jsonResponse({ error: validation.error }, 400);
        }
        try {
            return jsonResponse(await createProgram(db, validation.name, userId), 201);
        } catch (err) {
            if (err instanceof DuplicateNameError) {
                return jsonResponse({ error: err.message }, 409);
            }
            throw err;
        }
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handleProgramResource(request, db, id) {
    if (request.method === "PATCH") {
        const body = await request.json().catch(() => ({}));
        const validation = validateProgramName(body.name);
        if (!validation.valid) {
            return jsonResponse({ error: validation.error }, 400);
        }
        try {
            const program = await renameProgram(db, id, validation.name);
            if (!program) {
                return jsonResponse({ error: "program not found" }, 404);
            }
            return jsonResponse(program);
        } catch (err) {
            if (err instanceof DuplicateNameError) {
                return jsonResponse({ error: err.message }, 409);
            }
            throw err;
        }
    }

    if (request.method === "DELETE") {
        const deleted = await deleteProgram(db, id);
        if (!deleted) {
            return jsonResponse({ error: "program not found" }, 404);
        }
        return new Response(null, { status: 204 });
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handlePhasesCollection(request, db) {
    if (request.method === "GET") {
        return jsonResponse(await listPhases(db));
    }

    if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const validation = validatePhaseName(body.name);
        if (!validation.valid) {
            return jsonResponse({ error: validation.error }, 400);
        }
        try {
            return jsonResponse(await createPhase(db, validation.name), 201);
        } catch (err) {
            if (err instanceof DuplicateNameError) {
                return jsonResponse({ error: err.message }, 409);
            }
            throw err;
        }
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handleRename(request, db, id, validateFn, renameFn, notFoundMessage) {
    const body = (await request.json().catch(() => null)) ?? {};
    const validation = validateFn(body.name);
    if (!validation.valid) {
        return jsonResponse({ error: validation.error }, 400);
    }
    try {
        const resource = await renameFn(db, id, validation.name);
        if (!resource) {
            return jsonResponse({ error: notFoundMessage }, 404);
        }
        return jsonResponse(resource);
    } catch (err) {
        if (err instanceof DuplicateNameError) {
            return jsonResponse({ error: err.message }, 409);
        }
        throw err;
    }
}

async function handleDeleteWithConflict(db, id, deleteFn, notFoundMessage, ConflictErrorType) {
    try {
        const deleted = await deleteFn(db, id);
        if (!deleted) {
            return jsonResponse({ error: notFoundMessage }, 404);
        }
        return new Response(null, { status: 204 });
    } catch (err) {
        if (err instanceof ConflictErrorType) {
            return jsonResponse({ error: err.message }, 409);
        }
        throw err;
    }
}

async function handlePhaseResource(request, db, id) {
    if (request.method === "PATCH") {
        return handleRename(request, db, id, validatePhaseName, renamePhase, "phase not found");
    }

    if (request.method === "DELETE") {
        return handleDeleteWithConflict(db, id, deletePhase, "phase not found", PhaseInUseError);
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handleExercisesCollection(request, db) {
    if (request.method === "GET") {
        return jsonResponse(await listExercises(db));
    }

    if (request.method === "POST") {
        const body = (await request.json().catch(() => null)) ?? {};
        const validation = validateExerciseName(body.name);
        if (!validation.valid) {
            return jsonResponse({ error: validation.error }, 400);
        }
        try {
            return jsonResponse(await createExercise(db, validation.name), 201);
        } catch (err) {
            if (err instanceof DuplicateNameError) {
                return jsonResponse({ error: err.message }, 409);
            }
            throw err;
        }
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handleExerciseResource(request, env, id) {
    const db = env.DB;
    if (request.method === "PATCH") {
        return handleRename(
            request,
            db,
            id,
            validateExerciseName,
            renameExercise,
            "exercise not found"
        );
    }

    if (request.method === "DELETE") {
        return handleDeleteWithConflict(
            db,
            id,
            (database, exerciseId) => deleteExercise(database, exerciseId, env.IMAGES),
            "exercise not found",
            ExerciseInUseError
        );
    }

    return new Response("Method not allowed", { status: 405 });
}

function tooLargeMessage() {
    return `Image must be at most ${MAX_IMAGE_BYTES} bytes`;
}

// Returns the body bytes, or null when the body exceeds MAX_IMAGE_BYTES. Never buffers
// more than the cap: an oversize Content-Length is rejected before any read, and a
// body without one is read chunk by chunk and abandoned as soon as the total passes it.
async function readCappedBody(request) {
    const declared = Number(request.headers.get("content-length"));
    if (declared > MAX_IMAGE_BYTES) {
        return null;
    }

    if (!request.body) {
        return new Uint8Array(0);
    }

    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        total += value.byteLength;
        if (total > MAX_IMAGE_BYTES) {
            await reader.cancel();
            return null;
        }
        chunks.push(value);
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
}

async function handleExerciseImageUpload(request, env, id) {
    if (!(await exerciseExists(env.DB, id))) {
        return jsonResponse({ error: "exercise not found" }, 404);
    }

    const declaredType = request.headers.get("content-type");
    if (!supportedImageType(declaredType)) {
        const rejection = unsupportedTypeRejection();
        return jsonResponse({ error: rejection.error }, rejection.status);
    }

    const body = await readCappedBody(request);
    if (!body) {
        return jsonResponse({ error: tooLargeMessage() }, 413);
    }

    const validation = validateImage(body, declaredType);
    if (!validation.valid) {
        return jsonResponse({ error: validation.error }, validation.status);
    }

    const exercise = await setExerciseImage(env.DB, env.IMAGES, id, body, validation.contentType);
    if (!exercise) {
        return jsonResponse({ error: "exercise not found" }, 404);
    }
    return jsonResponse(exercise);
}

async function handleExerciseImageServe(env, id) {
    const image = await getExerciseImage(env.DB, env.IMAGES, id);
    if (!image) {
        return jsonResponse({ error: "image not found" }, 404);
    }

    // The URL carries a per-upload version (see exercises.js toExercise), so a replaced
    // image is always fetched from a new URL and this response can be cached forever.
    return new Response(image.body, {
        headers: {
            "content-type": image.contentType ?? "application/octet-stream",
            "x-content-type-options": "nosniff",
            "cache-control": "private, max-age=31536000, immutable",
        },
    });
}

async function handleExerciseImageResource(request, env, id) {
    if (request.method === "PUT") {
        return handleExerciseImageUpload(request, env, id);
    }

    if (request.method === "GET") {
        return handleExerciseImageServe(env, id);
    }

    if (request.method === "DELETE") {
        if (!(await deleteExerciseImage(env.DB, env.IMAGES, id))) {
            return jsonResponse({ error: "image not found" }, 404);
        }
        return new Response(null, { status: 204 });
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handleSessionsCollection(request, db, programId) {
    if (!(await programExists(db, programId))) {
        return jsonResponse({ error: "program not found" }, 404);
    }

    if (request.method === "GET") {
        return jsonResponse(await listSessions(db, programId));
    }

    if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const validation = validateSessionName(body.name);
        if (!validation.valid) {
            return jsonResponse({ error: validation.error }, 400);
        }
        try {
            return jsonResponse(await createSession(db, programId, validation.name), 201);
        } catch (err) {
            if (err instanceof DuplicateNameError) {
                return jsonResponse({ error: err.message }, 409);
            }
            throw err;
        }
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handleSessionResource(request, db, programId, id) {
    if (request.method === "PATCH") {
        const body = await request.json().catch(() => ({}));
        const validation = validateSessionName(body.name);
        if (!validation.valid) {
            return jsonResponse({ error: validation.error }, 400);
        }
        try {
            const session = await renameSession(db, programId, id, validation.name);
            if (!session) {
                return jsonResponse({ error: "session not found" }, 404);
            }
            return jsonResponse(session);
        } catch (err) {
            if (err instanceof DuplicateNameError) {
                return jsonResponse({ error: err.message }, 409);
            }
            throw err;
        }
    }

    if (request.method === "DELETE") {
        const deleted = await deleteSession(db, programId, id);
        if (!deleted) {
            return jsonResponse({ error: "session not found" }, 404);
        }
        return new Response(null, { status: 204 });
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handleSessionPhasesCollection(request, db, sessionId) {
    if (request.method === "GET") {
        return jsonResponse(await listSessionPhases(db, sessionId));
    }

    if (request.method === "POST") {
        const body = (await request.json().catch(() => null)) ?? {};
        const phaseId = body.phaseId;
        if (typeof phaseId !== "string" || !(await phaseExists(db, phaseId))) {
            return jsonResponse({ error: "phaseId is required and must reference an existing phase" }, 400);
        }
        try {
            return jsonResponse(await createSessionPhase(db, sessionId, phaseId), 201);
        } catch (err) {
            if (err instanceof SessionNotFoundError) {
                return jsonResponse({ error: "session not found" }, 404);
            }
            if (err instanceof SessionPhaseInvalidPhaseError) {
                return jsonResponse({ error: err.message }, 400);
            }
            throw err;
        }
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handleSessionPhaseResource(request, db, sessionId, id) {
    if (request.method === "DELETE") {
        const deleted = await deleteSessionPhase(db, sessionId, id);
        if (!deleted) {
            return jsonResponse({ error: "session phase not found" }, 404);
        }
        return new Response(null, { status: 204 });
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handleProgramExercisesCollection(request, db, sessionPhaseId) {
    if (request.method === "GET") {
        return jsonResponse(await listProgramExercises(db, sessionPhaseId));
    }

    if (request.method === "POST") {
        const body = (await request.json().catch(() => null)) ?? {};
        const validation = validateCreateProgramExercise(body);
        if (!validation.valid) {
            return jsonResponse({ error: validation.error }, 400);
        }
        if (!(await exerciseExists(db, validation.exerciseId))) {
            return jsonResponse(
                { error: "exerciseId is required and must reference an existing exercise" },
                400,
            );
        }
        return jsonResponse(
            await createProgramExercise(db, sessionPhaseId, validation),
            201,
        );
    }

    return new Response("Method not allowed", { status: 405 });
}

async function handleProgramExerciseResource(request, db, sessionPhaseId, id) {
    if (request.method === "PATCH") {
        const existingType = await getProgramExerciseType(db, sessionPhaseId, id);
        if (existingType === null) {
            return jsonResponse({ error: "program exercise not found" }, 404);
        }
        const body = (await request.json().catch(() => null)) ?? {};
        const validation = validateUpdateProgramExercise(body, existingType);
        if (!validation.valid) {
            return jsonResponse({ error: validation.error }, 400);
        }
        const programExercise = await updateProgramExercise(
            db,
            sessionPhaseId,
            id,
            validation.updates,
        );
        if (!programExercise) {
            return jsonResponse({ error: "program exercise not found" }, 404);
        }
        return jsonResponse(programExercise);
    }

    if (request.method === "DELETE") {
        const deleted = await deleteProgramExercise(db, sessionPhaseId, id);
        if (!deleted) {
            return jsonResponse({ error: "program exercise not found" }, 404);
        }
        return new Response(null, { status: 204 });
    }

    return new Response("Method not allowed", { status: 405 });
}

// Falls through to the assets binding first (the Blazor static output) rather than a
// hardcoded 404, so a request the platform's own asset routing didn't already
// intercept still gets a real response.
function notFoundOrAssets(request, env) {
    if (env.ASSETS) {
        return env.ASSETS.fetch(request);
    }
    return withCors(new Response("Not found", { status: 404 }), request);
}

// /api/programs-tree (length 2 only) -- a separate top-level resource name from
// /api/programs so it never collides with that route's :id/sessions/... dispatch.
async function routeProgramsTree(request, env, segments) {
    if (segments.length !== 2) {
        return notFoundOrAssets(request, env);
    }

    return withCors(await handleProgramsTree(request, env.DB), request);
}

// /api/phases (collection, length 2) or /api/phases/:id (resource, length 3)
// -- a flat resource, unlike programs/sessions below.
async function routePhases(request, env, segments) {
    if (segments.length > 3) {
        return notFoundOrAssets(request, env);
    }

    const id = segments[2];
    const response = id
        ? await handlePhaseResource(request, env.DB, id)
        : await handlePhasesCollection(request, env.DB);
    return withCors(response, request);
}

function isExerciseImageRoute(segments) {
    return segments.length === 4 && segments[1] === "exercises" && segments[3] === "image";
}

// /api/exercises (collection, length 2), /api/exercises/:id (resource, length 3), or
// /api/exercises/:id/image (the exercise's single image, length 4) -- a flat resource,
// unlike programs/sessions below.
async function routeExercises(request, env, segments) {
    if (isExerciseImageRoute(segments)) {
        return withCors(await handleExerciseImageResource(request, env, segments[2]), request);
    }

    if (segments.length > 3) {
        return notFoundOrAssets(request, env);
    }

    const id = segments[2];
    const response = id
        ? await handleExerciseResource(request, env, id)
        : await handleExercisesCollection(request, env.DB);
    return withCors(response, request);
}

function isSessionsRoute(segments) {
    return segments.length >= 4 && segments.length <= 5 && segments[3] === "sessions";
}

function isSessionPhasesRoute(segments) {
    return (
        segments.length >= 6 &&
        segments.length <= 7 &&
        segments[3] === "sessions" &&
        segments[5] === "phases"
    );
}

function isProgramExercisesRoute(segments) {
    return (
        segments.length >= 8 &&
        segments.length <= 9 &&
        segments[3] === "sessions" &&
        segments[5] === "phases" &&
        segments[7] === "exercises"
    );
}

// /api/programs/:id/sessions/:sessionId/phases (doubly-nested collection, length 6) or
// /api/programs/:id/sessions/:sessionId/phases/:id (doubly-nested resource, length 7).
async function routeSessionPhases(request, env, segments) {
    const programId = segments[2];
    const sessionId = segments[4];
    if (!(await sessionExists(env.DB, programId, sessionId))) {
        return withCors(jsonResponse({ error: "session not found" }, 404), request);
    }
    const id = segments[6];
    const response = id
        ? await handleSessionPhaseResource(request, env.DB, sessionId, id)
        : await handleSessionPhasesCollection(request, env.DB, sessionId);
    return withCors(response, request);
}

// /api/programs/:id/sessions/:sessionId/phases/:sessionPhaseId/exercises (triply-nested
// collection, length 8) or .../exercises/:id (triply-nested resource, length 9).
async function routeProgramExercises(request, env, segments) {
    const programId = segments[2];
    const sessionId = segments[4];
    const sessionPhaseId = segments[6];
    if (!(await sessionExists(env.DB, programId, sessionId))) {
        return withCors(jsonResponse({ error: "session not found" }, 404), request);
    }
    if (!(await programExerciseSessionPhaseExists(env.DB, sessionId, sessionPhaseId))) {
        return withCors(jsonResponse({ error: "session phase not found" }, 404), request);
    }
    const id = segments[8];
    const response = id
        ? await handleProgramExerciseResource(request, env.DB, sessionPhaseId, id)
        : await handleProgramExercisesCollection(request, env.DB, sessionPhaseId);
    return withCors(response, request);
}

// /api/programs/:id/sessions (nested collection, length 4) or
// /api/programs/:id/sessions/:sessionId (nested resource, length 5).
async function routeSessions(request, env, segments) {
    const programId = segments[2];
    const sessionId = segments[4];
    const response = sessionId
        ? await handleSessionResource(request, env.DB, programId, sessionId)
        : await handleSessionsCollection(request, env.DB, programId);
    return withCors(response, request);
}

// /api/programs (collection, length 2) or /api/programs/:id (resource, length 3).
async function routeProgramResourceOrCollection(request, env, segments, identity) {
    const id = segments[2];
    const response = id
        ? await handleProgramResource(request, env.DB, id)
        : await handleProgramsCollection(request, env.DB, identity.userId);
    return withCors(response, request);
}

// Dispatches to the program-scoped router matching segments, falling through the
// nesting levels from deepest to shallowest; anything past those, including trailing
// segments, is not a route this function owns, so it returns null and the caller falls
// through to notFoundOrAssets.
async function routePrograms(request, env, segments, identity) {
    if (isProgramExercisesRoute(segments)) {
        return routeProgramExercises(request, env, segments);
    }

    if (isSessionPhasesRoute(segments)) {
        return routeSessionPhases(request, env, segments);
    }

    if (isSessionsRoute(segments)) {
        return routeSessions(request, env, segments);
    }

    if (segments.length > 3) {
        return null;
    }

    return routeProgramResourceOrCollection(request, env, segments, identity);
}

// Every /api route except version and me. Kept as one function so fetch can measure all
// of them in one place.
async function routeData(request, env, segments, metricsContext) {
    // The image read is the one data route open to the User role (the workout app
    // shows these images); every other route, including image PUT/DELETE, requires
    // Administrator.
    const isImageRead = request.method === "GET" && isExerciseImageRoute(segments);
    const enforcement = isImageRead
        ? await enforceAuthenticated(request, env, metricsContext)
        : await enforceAdministrator(request, env, metricsContext);
    if (enforcement.response) {
        return withCors(enforcement.response, request);
    }
    const { identity } = enforcement;

    if (segments[1] === "programs-tree") {
        return routeProgramsTree(request, env, segments);
    }

    if (segments[1] === "phases") {
        return routePhases(request, env, segments);
    }

    if (segments[1] === "exercises") {
        return routeExercises(request, env, segments);
    }

    if (segments[1] === "programs") {
        const response = await routePrograms(request, env, segments, identity);
        if (response) {
            return response;
        }
    }

    return notFoundOrAssets(request, env);
}

export default {
    async fetch(request, env) {
        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: corsHeadersFor(request) ?? {} });
        }

        const url = new URL(request.url);
        const segments = url.pathname.split("/").filter(Boolean);

        if (segments[0] === "api" && segments[1] === "version" && segments.length === 2) {
            return withCors(handleVersion(request, env), request);
        }

        if (segments[0] === "api" && segments[1] === "me" && segments.length === 2) {
            return withCors(await handleMe(request, env), request);
        }

        if (segments[0] !== "api") {
            return notFoundOrAssets(request, env);
        }

        return measureOperation(request, env, segments, (metricsContext) =>
            routeData(request, env, segments, metricsContext),
        );
    },
};

// Exported for direct unit testing (see index.test.js): the enforcement wiring maps
// checkIdentity's normalized result to a status code/response shape that's simplest to
// verify by calling these directly with a fake env, rather than through SELF.fetch --
// SELF.fetch always runs under wrangler.jsonc's LOCAL_DEV_BYPASS var, which vitest's
// Miniflare instance treats as fixed at startup (not overridable per test).
export { enforceAdministrator, handleMe };
