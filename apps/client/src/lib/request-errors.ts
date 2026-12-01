/**
 * What a person is told when a request to the node fails. People walk in and out of range all the time, and a
 * browser describes that in its own words ("Failed to fetch", "Load failed", "signal is aborted without
 * reason"), in English, whatever the network's language. Those cases get one translated sentence instead; a
 * refusal from the node (`ApiError`) keeps its own text, which already names what went wrong.
 */
import { t } from "../i18n";
import { ApiError } from "./api";
import { isHostKeyPinBroken, SessionMissingError } from "./transport";

/**
 * Whether `error` means the node couldn't be reached or didn't answer in time: `fetch` rejects with a
 * `TypeError` when the network fails, and with an `AbortError` (or `TimeoutError`) when a time limit cut it.
 */
export function isNetworkFailure(error: unknown): boolean {
  if (error instanceof TypeError) {
    return true;
  }
  const name = error && typeof error === "object" ? (error as { name?: unknown }).name : undefined;
  return name === "AbortError" || name === "TimeoutError";
}

/**
 * The text to show for a failed request.
 *
 * @param error - What the request threw.
 * @param fallback - The text for something that is not an `Error` at all.
 * @param unreachable - The text for a node out of reach; a send passes one that says the message is kept.
 */
export function requestErrorText(error: unknown, fallback: string, unreachable = t("app.networkUnreachable")): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof SessionMissingError) {
    // Only a node holding another key needs a new scan. Otherwise there is just no session yet: the node is
    // out of reach or slow, and the boot pass and the socket reconnect will set one up.
    return isHostKeyPinBroken() ? t("gate.needsQrKeyChanged") : unreachable;
  }
  if (isNetworkFailure(error)) {
    return unreachable;
  }
  return error instanceof Error ? error.message : fallback;
}
