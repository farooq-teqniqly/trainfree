import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "./index.js";

function metricsEnv(overrides = {}) {
    return { ...env, METRICS: { writeDataPoint: vi.fn() }, ...overrides };
}

// env.LOCAL_DEV_BYPASS is unset here so the request goes through the identity binding.
function identityEnv(status, body) {
    return metricsEnv({
        LOCAL_DEV_BYPASS: undefined,
        ADMIN_INTERNAL_KEY: "the-internal-key",
        IDENTITY: { fetch: async () => Response.json(body ?? {}, { status }) },
    });
}

function request(method, path, body, headers = { "content-type": "application/json" }) {
    return new Request(`http://worker${path}`, { method, headers, body });
}

function dataPoints(fakeEnv) {
    return fakeEnv.METRICS.writeDataPoint.mock.calls.map(([point]) => point);
}

function expectedPoint(action, outcome, userId = "USR-LOCALDEV") {
    return {
        indexes: [action],
        blobs: [action, outcome, userId],
        doubles: [expect.any(Number)],
    };
}

async function createProgram(fakeEnv, name) {
    const response = await worker.fetch(
        request("POST", "/api/programs", JSON.stringify({ name })),
        fakeEnv,
    );
    return response.json();
}

describe("domain operation metrics", () => {
    afterEach(() => vi.restoreAllMocks());

    it("records one data point for a successful operation", async () => {
        const fakeEnv = metricsEnv();

        await createProgram(fakeEnv, "Metrics ok");

        expect(dataPoints(fakeEnv)).toEqual([expectedPoint("program.create", "ok")]);
    });

    it("records the time spent handling the request in milliseconds", async () => {
        let now = 1000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const fakeEnv = identityEnv(503);
        fakeEnv.IDENTITY.fetch = async () => {
            now += 42;
            return new Response(null, { status: 503 });
        };

        await worker.fetch(request("GET", "/api/programs"), fakeEnv);

        expect(dataPoints(fakeEnv)[0].doubles).toEqual([42]);
    });

    it.each([
        [400, "invalid", "program.create", "POST", "/api/programs", "{}"],
        [404, "not_found", "program.delete", "DELETE", "/api/programs/PRG-MISSING"],
        [404, "not_found", "session.list", "GET", "/api/programs/PRG-MISSING/sessions"],
    ])("records a %i response as %s", async (status, outcome, action, method, path, body) => {
        const fakeEnv = metricsEnv();

        const response = await worker.fetch(request(method, path, body), fakeEnv);

        expect(response.status).toBe(status);
        expect(dataPoints(fakeEnv)).toEqual([expectedPoint(action, outcome)]);
    });

    it("records a duplicate name as conflict", async () => {
        await createProgram(metricsEnv(), "Metrics duplicate");
        const fakeEnv = metricsEnv();

        await createProgram(fakeEnv, "Metrics duplicate");

        expect(dataPoints(fakeEnv)).toEqual([expectedPoint("program.create", "conflict")]);
    });

    it.each([
        [415, "text/plain", "hello"],
        [413, "image/png", new Uint8Array(6 * 1024 * 1024)],
    ])("records a %i image upload as invalid", async (status, contentType, body) => {
        const created = await worker.fetch(
            request("POST", "/api/exercises", JSON.stringify({ name: `Metrics ${status}` })),
            metricsEnv(),
        );
        const { id } = await created.json();
        const fakeEnv = metricsEnv();

        const response = await worker.fetch(
            request("PUT", `/api/exercises/${id}/image`, body, { "content-type": contentType }),
            fakeEnv,
        );

        expect(response.status).toBe(status);
        expect(dataPoints(fakeEnv)).toEqual([expectedPoint("exercise_image.upload", "invalid")]);
    });

    it.each([
        [401, "denied", undefined, ""],
        [403, "denied", undefined, ""],
        [503, "error", undefined, ""],
        [200, "denied", { email: "u@x.com", userId: "USR-USER01", role: "User" }, "USR-USER01"],
    ])(
        "records an identity check answering %i as %s",
        async (identityStatus, outcome, identity, userId) => {
            const fakeEnv = identityEnv(identityStatus, identity);

            await worker.fetch(request("GET", "/api/programs"), fakeEnv);

            expect(dataPoints(fakeEnv)).toEqual([expectedPoint("program.list", outcome, userId)]);
        },
    );

    it("records an uncaught exception as error and still propagates it", async () => {
        const fakeEnv = metricsEnv({
            DB: {
                prepare() {
                    throw new Error("d1 is down");
                },
            },
        });

        await expect(worker.fetch(request("GET", "/api/phases"), fakeEnv)).rejects.toThrow(
            "d1 is down",
        );

        expect(dataPoints(fakeEnv)).toEqual([expectedPoint("phase.list", "error")]);
    });

    const sessionPath = "/api/programs/p/sessions/s";
    const exercisesPath = `${sessionPath}/phases/sp/exercises`;

    it.each([
        ["GET", "/api/programs-tree", "programs_tree.list"],
        ["GET", "/api/programs", "program.list"],
        ["POST", "/api/programs", "program.create"],
        ["PATCH", "/api/programs/p", "program.rename"],
        ["DELETE", "/api/programs/p", "program.delete"],
        ["GET", "/api/programs/p/sessions", "session.list"],
        ["POST", "/api/programs/p/sessions", "session.create"],
        ["PATCH", sessionPath, "session.rename"],
        ["DELETE", sessionPath, "session.delete"],
        ["GET", `${sessionPath}/phases`, "session_phase.list"],
        ["POST", `${sessionPath}/phases`, "session_phase.create"],
        ["DELETE", `${sessionPath}/phases/sp`, "session_phase.delete"],
        ["GET", exercisesPath, "program_exercise.list"],
        ["POST", exercisesPath, "program_exercise.create"],
        ["PATCH", `${exercisesPath}/pe`, "program_exercise.update"],
        ["DELETE", `${exercisesPath}/pe`, "program_exercise.delete"],
        ["GET", "/api/phases", "phase.list"],
        ["POST", "/api/phases", "phase.create"],
        ["PATCH", "/api/phases/ph", "phase.rename"],
        ["DELETE", "/api/phases/ph", "phase.delete"],
        ["GET", "/api/exercises", "exercise.list"],
        ["POST", "/api/exercises", "exercise.create"],
        ["PATCH", "/api/exercises/e", "exercise.rename"],
        ["DELETE", "/api/exercises/e", "exercise.delete"],
        ["GET", "/api/exercises/e/image", "exercise_image.get"],
        ["PUT", "/api/exercises/e/image", "exercise_image.upload"],
        ["DELETE", "/api/exercises/e/image", "exercise_image.delete"],
    ])("names %s %s as %s", async (method, path, action) => {
        const fakeEnv = metricsEnv();

        await worker.fetch(request(method, path), fakeEnv);

        expect(dataPoints(fakeEnv).map((point) => point.indexes[0])).toEqual([action]);
    });

    it.each([
        ["GET", "/api"],
        ["GET", "/api/nope"],
        ["GET", "/api/programs/p/nope"],
        ["GET", "/api/phases/ph/nope"],
    ])("records the unmatched request %s %s as unknown", async (method, path) => {
        const fakeEnv = metricsEnv();

        await worker.fetch(request(method, path), fakeEnv);

        expect(dataPoints(fakeEnv)).toEqual([expectedPoint("unknown", "not_found")]);
    });

    // Deployed, an unmatched path falls through to the assets binding, which can answer
    // a non-GET with 405.
    it("records an unmatched request the assets binding answers 405 as unknown", async () => {
        const fakeEnv = metricsEnv({
            ASSETS: { fetch: async () => new Response(null, { status: 405 }) },
        });

        const response = await worker.fetch(request("POST", "/api/nope"), fakeEnv);

        expect(response.status).toBe(405);
        expect(dataPoints(fakeEnv)).toEqual([expectedPoint("unknown", "not_found")]);
    });

    it.each([
        ["GET", "/api/version"],
        ["GET", "/api/me"],
        ["OPTIONS", "/api/programs"],
        ["PUT", "/api/programs"],
        ["GET", "/index.html"],
    ])("records nothing for %s %s", async (method, path) => {
        const fakeEnv = metricsEnv();

        await worker.fetch(request(method, path), fakeEnv);

        expect(dataPoints(fakeEnv)).toEqual([]);
    });

    it("leaves the response unchanged when the binding is missing", async () => {
        const fakeEnv = metricsEnv({ METRICS: undefined });

        const response = await worker.fetch(request("GET", "/api/phases"), fakeEnv);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(expect.any(Array));
    });

    it("leaves the response unchanged when writeDataPoint throws", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const writeDataPoint = vi.fn(() => {
            throw new Error("analytics engine is down");
        });
        const fakeEnv = metricsEnv({ METRICS: { writeDataPoint } });

        const response = await worker.fetch(request("GET", "/api/phases"), fakeEnv);

        expect(writeDataPoint).toHaveBeenCalledOnce();
        expect(response.status).toBe(200);
        expect(warn).toHaveBeenCalled();
    });
});
