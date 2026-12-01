import * as assert from "assert";
import { AWClient, HeartbeatBuffer, IEvent } from "../aw-client";

const sample = (
    seconds: number,
    data = { label: "same" },
    duration = 0,
): IEvent => ({
    timestamp: new Date(seconds * 1000),
    duration,
    data,
});

describe("Heartbeat pre-merging", () => {
    let originalFetch: typeof fetch;
    let sent: IEvent[];
    let client: AWClient;

    beforeEach(() => {
        sent = [];
        client = new AWClient("premerge-test");
        originalFetch = global.fetch;
        global.fetch = (async (_url, init) => {
            sent.push(JSON.parse(init!.body as string));
            return new Response(init!.body as string, { status: 200 });
        }) as typeof fetch;
    });
    afterEach(() => {
        global.fetch = originalFetch;
    });

    it("leaves ordinary heartbeat calls unbuffered", async () => {
        await Promise.all(
            [0, 1, 2].map((time) => client.heartbeat("test", 5, sample(time))),
        );
        assert.equal(sent.length, 3);
    });

    it("merges identical data into one request with the full duration", async () => {
        const buffer = new HeartbeatBuffer(client, "test", 5);
        for (let time = 0; time < 5; time++) buffer.heartbeat(sample(time));
        assert.equal(sent.length, 0);
        await buffer.flush();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].duration, 4);
        assert.equal(sent[0].timestamp, new Date(0).toISOString());
    });

    it("flushes on data changes, preserving request order", async () => {
        const buffer = new HeartbeatBuffer(client, "test", 5);
        buffer.heartbeat(sample(0));
        buffer.heartbeat(sample(1, { label: "changed" }));
        await buffer.flush();
        assert.deepEqual(
            sent.map((event) => event.data.label),
            ["same", "changed"],
        );
    });

    it("keeps gaps beyond pulsetime and out-of-order samples separate", async () => {
        const buffer = new HeartbeatBuffer(client, "test", 5);
        [0, 6, 3].forEach((time) => buffer.heartbeat(sample(time)));
        await buffer.flush();
        assert.equal(sent.length, 3);
    });

    it("does not merge samples whose keys differ but whose values are undefined", async () => {
        const buffer = new HeartbeatBuffer(client, "test", 5);
        buffer.heartbeat(sample(0, { title: undefined } as any));
        buffer.heartbeat(sample(1, { url: "x" } as any));
        await buffer.flush();
        assert.equal(sent.length, 2);
    });

    it("survives an onError handler that throws", async () => {
        const failure = new Error("offline");
        global.fetch = async () => {
            throw failure;
        };
        const unhandled: unknown[] = [];
        const listener = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", listener);
        try {
            const buffer = new HeartbeatBuffer(client, "test", 5, {
                onError: () => {
                    throw new Error("handler bug");
                },
            });
            buffer.heartbeat(sample(0));
            await assert.rejects(buffer.flush(), (error) => error === failure);
            await new Promise((resolve) => setTimeout(resolve, 20));
        } finally {
            process.off("unhandledRejection", listener);
        }
        assert.deepEqual(unhandled, []);
    });

    it("includes the pulsetime boundary and never shortens overlapping samples", async () => {
        const buffer = new HeartbeatBuffer(client, "test", 5);
        buffer.heartbeat(sample(0, { label: "same" }, 10));
        buffer.heartbeat(sample(2));
        buffer.heartbeat(sample(15, { label: "same" }, 1));
        await buffer.flush();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].duration, 16);
    });

    it("compares data independent of property order and snapshots caller mutations", async () => {
        const buffer = new HeartbeatBuffer(client, "test", 5);
        const first: IEvent = { timestamp: new Date(0), data: { a: 1, b: 2 } };
        buffer.heartbeat(first);
        first.data.a = 999;
        first.timestamp.setTime(999);
        buffer.heartbeat({ timestamp: new Date(1000), data: { b: 2, a: 1 } });
        await buffer.flush();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].duration, 1);
        assert.deepEqual(sent[0].data, { a: 1, b: 2 });
    });

    it("delivers the last sample on a timer without another heartbeat", async () => {
        const buffer = new HeartbeatBuffer(client, "test", 5, {
            commitInterval: 0.01,
        });
        buffer.heartbeat(sample(0));
        await new Promise((resolve) => setTimeout(resolve, 30));
        // Assert before flush(): flush() sends any pending sample
        // unconditionally, so a broken or unarmed commit timer would still
        // produce exactly one request and the test would pass.
        assert.equal(sent.length, 1);
        await buffer.flush();
    });

    it("drains a sample that arrives while flush is awaiting", async () => {
        // Regression: flush() used to snapshot inFlight once, so a sample that
        // arrived mid-flush stayed pending and was lost if the caller exited
        // right after flush() (the documented shutdown pattern).
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let calls = 0;
        global.fetch = (async (_url, init) => {
            sent.push(JSON.parse(init!.body as string));
            calls++;
            if (calls === 1) await gate;
            return new Response(init!.body as string, { status: 200 });
        }) as typeof fetch;

        const buffer = new HeartbeatBuffer(client, "test", 5, {
            commitInterval: 60,
        });
        buffer.heartbeat(sample(0));
        const flush = buffer.flush();
        await new Promise((resolve) => setTimeout(resolve, 5));
        buffer.heartbeat(sample(100));
        release();
        await flush;
        assert.equal(sent.length, 2);
    });

    it("drains a mid-flush sample before reporting an earlier failure", async () => {
        // flush() must not abandon queued samples just because an earlier
        // request failed; it drains everything, then throws the first error.
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let calls = 0;
        global.fetch = (async (_url, init) => {
            sent.push(JSON.parse(init!.body as string));
            calls++;
            if (calls === 1) {
                await gate;
                throw new Error("offline");
            }
            return new Response(init!.body as string, { status: 200 });
        }) as typeof fetch;

        const buffer = new HeartbeatBuffer(client, "test", 5, {
            commitInterval: 60,
            onError: () => {
                // expected in this test
            },
        });
        buffer.heartbeat(sample(0));
        const flush = buffer.flush();
        await new Promise((resolve) => setTimeout(resolve, 5));
        buffer.heartbeat(sample(100));
        release();
        await assert.rejects(flush, /offline/);
        assert.equal(sent.length, 2);
    });

    it("reports transport failures to flush and the background error handler", async () => {
        const failure = new Error("offline");
        const errors: unknown[] = [];
        global.fetch = async () => {
            throw failure;
        };
        const buffer = new HeartbeatBuffer(client, "test", 5, {
            onError: (error) => errors.push(error),
        });
        buffer.heartbeat(sample(0));
        await assert.rejects(buffer.flush(), (error) => error === failure);
        assert.deepEqual(errors, [failure]);
    });

    it("flush waits for all outstanding sends before rejecting", async () => {
        // Regression for Promise.all: if request A fails before request B
        // completes, Promise.all rejects immediately while B is still running.
        // Promise.allSettled waits for both before the caller sees the failure.
        let releaseB!: () => void;
        let callCount = 0;
        const failure = new Error("offline");
        global.fetch = (async () => {
            const n = ++callCount;
            if (n === 1) throw failure; // request A: fails immediately
            // request B: blocks until released
            await new Promise<void>((r) => {
                releaseB = r;
            });
            return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch;
        const buffer = new HeartbeatBuffer(client, "test", 5, {
            onError: () => {
                // intentionally empty: this test checks flush ordering, not error handling
            },
        });
        buffer.heartbeat(sample(0));
        buffer.heartbeat(sample(10)); // different data → sends sample(0) → A
        const flushPromise = buffer.flush(); // sends sample(10) → B (blocks)
        // Let microtasks run: A rejects, B starts but blocks.
        await new Promise((r) => setTimeout(r, 0));
        // flush() must still be pending — it must be waiting for B.
        let flushed = false;
        flushPromise.then(
            () => {
                flushed = true;
            },
            () => {
                flushed = true;
            },
        );
        await Promise.resolve();
        assert.equal(
            flushed,
            false,
            "flush() must not settle while B is still in-flight",
        );
        releaseB();
        await assert.rejects(flushPromise, (error) => error === failure);
    });

    it("reports background timer failures without an unhandled rejection", async () => {
        const failure = new Error("offline");
        global.fetch = async () => {
            throw failure;
        };
        let report: (error: unknown) => void;
        const reported = new Promise((resolve) => {
            report = resolve;
        });
        const buffer = new HeartbeatBuffer(client, "test", 5, {
            commitInterval: 0.01,
            onError: (error) => report(error),
        });
        buffer.heartbeat(sample(0));
        assert.equal(await reported, failure);
        await buffer.flush();
    });

    it("rejects a commitInterval larger than setTimeout can represent", () => {
        // Regression: an interval above 2**31-1 ms is clamped to 1 ms by the
        // runtime, so a "rarely flush" interval fired after the first sample
        // and nearly every sample became its own request.
        for (const commitInterval of [3_000_000, 2_147_484, Infinity, NaN]) {
            assert.throws(
                () =>
                    new HeartbeatBuffer(client, "test", 5, { commitInterval }),
                /commitInterval must be a positive number of seconds/,
                `commitInterval=${commitInterval} should be rejected`,
            );
        }
    });

    it("accepts the largest commitInterval setTimeout can represent", () => {
        const buffer = new HeartbeatBuffer(client, "test", 5, {
            commitInterval: 2_147_483.647,
        });
        assert.ok(buffer instanceof HeartbeatBuffer);
    });

    it("isolates independent bucket buffers", async () => {
        const first = new HeartbeatBuffer(client, "first", 5);
        const second = new HeartbeatBuffer(client, "second", 5);
        first.heartbeat(sample(0));
        second.heartbeat(sample(1));
        await first.flush();
        assert.equal(sent.length, 1);
        await second.flush();
        assert.equal(sent.length, 2);
    });
});
