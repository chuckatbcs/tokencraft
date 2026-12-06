import { ApiError } from "@/lib/api";
import { verifyArtifact } from "@/lib/artifacts";
import { gatewayResponse, readGatewayWithBackoff, type ProjectScope } from "@/lib/gateway";
import { mediaArtifactPath, readMediaRun, retrieveMediaArchive, type MediaFile, type MediaReceipt } from "./mediaComparisonApi";

export type BlindMediaOutput = { receipt: MediaReceipt; deadline: number; file: MediaFile; archived: boolean };

export class BlindMediaError extends Error {}

export function blindMediaIssue(cause: unknown) {
  if (cause instanceof BlindMediaError) return cause.message;
  if (cause instanceof ApiError) {
    if (cause.status === 401 || cause.status === 403 || cause.code === "media_receipt_mismatch") {
      return "This output is unavailable in the current project or client scope.";
    }
    if (cause.status === 404 || cause.status === 410) return "This output is no longer retained or accessible.";
    if (cause.status === 429 || cause.status === 503) return "The gateway is busy. Try verifying the round again.";
  }
  return "The retained image could not be verified.";
}

export const candidateLabel = (index: number) => `Candidate ${String.fromCharCode(65 + index)}`;

export function shuffledReceipts(ids: readonly string[]) {
  const shuffled = [...ids];
  const random = new Uint32Array(1);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const bound = i + 1;
    const limit = Math.floor(0x1_0000_0000 / bound) * bound;
    do { crypto.getRandomValues(random); } while (random[0] >= limit);
    const j = random[0] % bound;
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function sameFile(a: MediaFile, b: MediaFile) {
  return a.contentType === b.contentType && a.reference.slot === b.reference.slot
    && a.reference.sha256 === b.reference.sha256 && a.reference.byte_length === b.reference.byte_length;
}

export function observeBlindOutput(output: BlindMediaOutput, data: Awaited<ReturnType<typeof readMediaRun>>["data"]) {
  if (!data || data.kind !== "image" || data.receipt.id !== output.receipt.id) return false;
  return output.archived ? data.archiveAvailable === true
    : Boolean(data.media && data.media.files.some((file) => sameFile(file, output.file)) && data.media.deadline > Date.now());
}

export async function authorizeBlindOutput(
  scope: ProjectScope, client: string | null, id: string, signal: AbortSignal, expected?: BlindMediaOutput,
): Promise<BlindMediaOutput> {
  const { data } = await readGatewayWithBackoff(() => readMediaRun(scope, client, id, signal, null),
    { backoff: { current: undefined }, expiresAt: performance.now() + 10_000, signal });
  if (!data || data.kind !== "image") throw new BlindMediaError("Blind review requires a completed image for every candidate.");
  const media = data.media ?? (data.archiveAvailable ? await retrieveMediaArchive(scope, id, "image", signal) : undefined);
  if (!media || media.deadline <= Date.now()) throw new BlindMediaError("This image is no longer retained or has expired.");
  const file = media.files.reduce((first, item) => item.reference.slot < first.reference.slot ? item : first);
  if (expected && (Boolean(media.archived) !== expected.archived || !sameFile(file, expected.file))) {
    throw new BlindMediaError("The retained image changed. Verify a new round before revealing provenance.");
  }
  return { receipt: data.receipt, deadline: media.deadline, file, archived: Boolean(media.archived) };
}

export async function readBlindImage(scope: ProjectScope, output: BlindMediaOutput, signal: AbortSignal) {
  const path = mediaArtifactPath(scope, output.receipt.id, output.file, output.archived);
  const response = await readGatewayWithBackoff(() => gatewayResponse(path, {
    cache: "no-store", redirect: "error", signal, headers: { Accept: "application/octet-stream" },
  }), { backoff: { current: undefined }, expiresAt: performance.now() + 15_000, signal });
  return verifyArtifact(response, signal, output.file.reference, output.file.contentType);
}
