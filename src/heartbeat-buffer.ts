import type { AWClient, IEvent } from "./aw-client";

/**
 * Largest delay setTimeout accepts. Runtimes store the delay as a signed
 * 32-bit integer, so anything above this is clamped to 1 ms (and Node emits a
 * TimeoutOverflowWarning) — which would turn a "rarely flush" interval into a
 * flush after the first sample.
 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

interface HeartbeatBufferOptions {
    /** Maximum buffering time, in seconds. Defaults to 10. */
    commitInterval?: number;
    /** Receives background send failures. Defaults to console.error. */
    onError?: (error: unknown) => void;
}

/** Opt-in pre-merging for one bucket; AWClient.heartbeat remains immediate. */
export class HeartbeatBuffer {
    private pending?: IEvent;
    private timer?: ReturnType<typeof setTimeout>;
    private inFlight = new Set<Promise<void>>();
    private commitInterval: number;
    private onError: (error: unknown) => void;

    constructor(
        private client: AWClient,
        private bucketId: string,
        private pulsetime: number,
        options: HeartbeatBufferOptions = {},
    ) {
        this.commitInterval = options.commitInterval ?? 10;
        if (
            !Number.isFinite(this.commitInterval) ||
            this.commitInterval <= 0 ||
            this.commitInterval * 1000 > MAX_TIMEOUT_MS
        ) {
            throw new Error(
                `commitInterval must be a positive number of seconds no larger than ${MAX_TIMEOUT_MS / 1000}`,
            );
        }
        this.onError = options.onError ?? console.error;
    }

    /** Buffer a snapshot of a sample, merging equal data within pulsetime. */
    public heartbeat(event: IEvent): void {
        const sample = {
            ...event,
            timestamp: new Date(event.timestamp),
            duration: event.duration ?? 0,
            data: { ...event.data },
        };
        if (this.pending) {
            const previous = this.pending;
            const gap =
                (sample.timestamp.getTime() - previous.timestamp.getTime()) /
                1000;
            const duration = previous.duration ?? 0;
            const keys = Object.keys(previous.data);
            const sameData =
                keys.length === Object.keys(sample.data).length &&
                keys.every(
                    (key) =>
                        Object.prototype.hasOwnProperty.call(
                            sample.data,
                            key,
                        ) && previous.data[key] === sample.data[key],
                );
            if (
                sameData &&
                duration >= 0 &&
                gap >= 0 &&
                gap <= duration + this.pulsetime
            ) {
                previous.duration = Math.max(duration, gap + sample.duration);
                return;
            }
            this.sendPending();
        }
        this.pending = sample;
        // Start once per batch, so frequent samples cannot postpone delivery.
        this.timer = setTimeout(
            () => this.sendPending(),
            this.commitInterval * 1000,
        );
        // Do not keep the process alive for a pending flush: a watcher that
        // exits without flush() would otherwise wait out the whole interval
        // (up to ~24.8 days). Browsers have no unref, hence the optional call.
        (this.timer as { unref?: () => void }).unref?.();
    }

    /**
     * Send pending data and wait for every outstanding send.
     *
     * Repeats until nothing is pending and no request is in flight: a sample
     * that arrives (or a timer that fires) while this is awaiting must not be
     * left behind, or a `flush()`-then-exit shutdown would drop it.
     */
    public async flush(): Promise<void> {
        let firstError: unknown;
        for (;;) {
            this.sendPending();
            const settled = await Promise.allSettled([...this.inFlight]);
            const rejected = settled.find(
                (r): r is PromiseRejectedResult => r.status === "rejected",
            );
            // Keep draining on failure: a sample that arrived mid-flush must
            // not be dropped just because an earlier request failed.
            if (rejected && firstError === undefined) {
                firstError = rejected.reason;
            }
            if (!this.pending && this.inFlight.size === 0) {
                if (firstError !== undefined) throw firstError;
                return;
            }
        }
    }

    private sendPending(): void {
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
        if (!this.pending) return;
        const event = this.pending;
        this.pending = undefined;
        // AWClient's existing per-bucket queue preserves transport order.
        const request = this.client.heartbeat(
            this.bucketId,
            this.pulsetime,
            event,
        );
        this.inFlight.add(request);
        request.then(
            () => this.inFlight.delete(request),
            (error) => {
                this.inFlight.delete(request);
                try {
                    this.onError(error);
                } catch {
                    // A throwing handler must not become an unhandled rejection.
                }
            },
        );
    }
}
