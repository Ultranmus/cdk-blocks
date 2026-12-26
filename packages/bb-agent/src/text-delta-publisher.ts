// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Most text (in UTF-16 code units) that waits while a publish is under way. It bounds the tokens a
 * model generates that nobody receives when publishing stalls, and it bounds a joined chunk: a code
 * unit takes at most 6 bytes in JSON, so far under Realtime's 128 KiB message limit.
 */
const MAX_PENDING_LENGTH = 2_048;

/** How long a cancelled turn still waits for a publish that is under way. */
const CANCEL_GRACE_MS = 3_000;

/**
 * Publishes the text deltas of a turn in order, one publish at a time, while the model streams. A
 * delta that arrives while nothing is being published goes out at once; the deltas that arrive during
 * a publish go out together in the next one.
 *
 * Call {@link flush} before publishing any other chunk, and before leaving the turn: once it has
 * resolved, all text is published.
 *
 * Both methods throw the error of a publish that failed, and no publish starts after that.
 *
 * The exception is a publish that is still under way {@link CANCEL_GRACE_MS} after the turn was
 * cancelled. Both methods then give up on it and throw. It can't be aborted, so its text can still
 * arrive after the turn's terminal chunk. The text queued behind it is dropped.
 */
export class TextDeltaPublisher {
	private pending = '';
	private publishing: Promise<void> | undefined;
	private failure: { error: unknown } | undefined;

	/** @param cancelSignal - Read at each wait: the agent replaces its signal when an invocation starts. */
	constructor(
		private readonly publish: (text: string) => Promise<void>,
		private readonly cancelSignal: () => AbortSignal,
	) {}

	/** Queue a delta. Await it before reading the model again: it waits while too much text is queued. */
	async push(text: string): Promise<void> {
		while (this.publishing && this.pending && this.pending.length + text.length > MAX_PENDING_LENGTH) {
			await this.settled(this.publishing);
		}
		if (this.failure) throw this.failure.error;
		this.pending += text;
		if (!this.publishing) this.publishPending();
	}

	/** Wait until every queued delta is published. */
	async flush(): Promise<void> {
		while (this.publishing) await this.settled(this.publishing);
		if (this.failure) throw this.failure.error;
	}

	/** `publishing` never rejects: nobody may be awaiting it, so a failure is kept for the next call. */
	private publishPending(): void {
		const text = this.pending;
		this.pending = '';
		this.publishing = this.publish(text).then(
			() => {
				this.publishing = undefined;
				if (this.pending) this.publishPending();
			},
			(error: unknown) => this.fail(error),
		);
	}

	private fail(error: unknown): void {
		this.failure ??= { error };
		this.pending = '';
		this.publishing = undefined;
	}

	/** Wait for `publishing`. Once the turn is cancelled, give up on it after {@link CANCEL_GRACE_MS}. */
	private async settled(publishing: Promise<void>): Promise<void> {
		const signal = this.cancelSignal();
		let timer: NodeJS.Timeout | undefined;
		let onCancel = () => {};
		const gaveUp = new Promise<void>((resolve) => {
			onCancel = () => {
				timer = setTimeout(() => {
					this.fail(new Error('The turn was cancelled while its text could not be published'));
					resolve();
				}, CANCEL_GRACE_MS);
			};
		});
		if (signal.aborted) onCancel();
		else signal.addEventListener('abort', onCancel, { once: true });
		try {
			await Promise.race([publishing, gaveUp]);
		} finally {
			clearTimeout(timer);
			signal.removeEventListener('abort', onCancel);
		}
	}
}
