import { execFile, type ExecFileOptions } from "node:child_process";

/**
 * Bounded I/O for work that must never hang the daemon.
 *
 * `execFile`'s `timeout` only sends SIGTERM by default. A helper that ignores
 * SIGTERM (or sits in an uninterruptible syscall) would keep the promise
 * pending forever, so the hard deadline here escalates to SIGKILL.
 */
export type BoundedExecOptions = Omit<ExecFileOptions, "encoding" | "killSignal"> & { timeout: number };

export function execFileBounded(
	file: string,
	args: readonly string[],
	options: BoundedExecOptions,
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(file, args, { ...options, encoding: "utf8", killSignal: "SIGKILL" }, (error, stdout, stderr) => {
			if (error) {
				reject(Object.assign(error, { stdout, stderr }));
				return;
			}
			resolve({ stdout, stderr });
		});
	});
}

/** Fetch with a hard deadline, composed with any caller-provided abort signal. */
export function fetchBounded(
	input: string | URL | Request,
	init: RequestInit = {},
	timeoutMs = 30_000,
): Promise<Response> {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
	return fetch(input, { ...init, signal });
}
