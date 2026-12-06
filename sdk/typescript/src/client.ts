import { ArtifactTransferError, readArtifact, readVerifiedContent, sha256, validContentType, validateArtifactRef } from "./content.js";
import type { ContentMetadata, DownloadOptions, RetainedContent, VerifiedArtifact } from "./content.js";
import type { ModelBenchmarkOptions, ModelBenchmarkReport } from "./benchmarks.js";
import { compatibleEnvelope, compatibleReceipt, readChatStream } from "./compatible-chat.js";
import type {
  BackgroundResponse, BackgroundResponseInput, BackgroundResponseOptions, BackgroundResponseReadOptions,
  BackgroundResponseReceipt,
} from "./background-responses.js";
import type { ChatBatch, ChatBatchInput, ChatBatchOptions, ChatBatchPage, ChatBatchSubmitOptions, ChatBatchSummary, ChatChunkHandler,
  ChatSynthesisInput, ChatSynthesisQuote,
  ChatCompletion, ChatCompletionInput, ChatCompletionResult, CompatibleChatOptions, CompatibleChatReceipt } from "./compatible-chat.js";
import type { GenerationMetadata } from "./generation-metadata.js";
import type { ImageGeneration, ImageGenerationInput, ImageGenerationQuote, ImageGenerationReceipt, ImagePreviewFrame, ImageSubmitOptions } from "./images.js";
import type { VideoGeneration, VideoGenerationInput, VideoGenerationQuote, VideoGenerationReceipt, VideoHistoryPage, VideoReadOptions, VideoSubmitOptions } from "./videos.js";
import type { AnalyticsMetadata, AnalyticsOptions, AnalyticsReportSpec } from "./analytics.js";
import { checkedManagedReceipt, managedKeyPath } from "./management-keys.js";
import type { ManagedInferenceKeyInput, ManagedInferenceKeyListOptions, ManagedInferenceKeyPage,
  ManagedInferenceKeyReceipt, ManagedInferenceKeyWriteOptions } from "./management-keys.js";
import type { DecisionReceipt, DecisionRequest, DecisionSubmitOptions, DecisionView } from "./decisions.js";
import type { ExtractionReceipt, ExtractionRequest, ExtractionSubmitOptions, ExtractionView } from "./extractions.js";
import { audioModelPath, readSpeech, readTranscription, requestedTimestamps, transcriptionForm } from "./audio.js";
import type { AudioCatalogOperation, AudioCatalogOptions, AudioModel, AudioModelList, AudioOptions, SpeechInput, SpeechResult, TranscriptionInput, TranscriptionResult, TranscriptionUpload } from "./audio.js";
import { checkedEmbeddings } from "./embeddings.js";
import type { EmbeddingInput, EmbeddingOptions, EmbeddingResult } from "./embeddings.js";
import { checkedRanking } from "./rerank.js";
import type { RerankInput, RerankOptions, RerankResult } from "./rerank.js";
import type { WebFetchProviderResult, WebFetchRequest, WebSearchProviderResult, WebSearchRequest } from "./types.js";
import type { WorkloadIdentityToken } from "./workload-identity.js";
import type { RequestSessionDetail, RequestSessionList, RequestSessionOptions } from "./request-sessions.js";
import type { ChatRouter, RouterActivity, RouterActivityOptions } from "./router-activity.js";
import { inferenceDigest, validateInferenceApp } from "./inference-apps.js";
import type { InferenceAppAuthorization, InferenceAppExchange, InferenceAppToken } from "./inference-apps.js";
import { managedPresetPath, presetPath, validPresetRevision, validPresetSlug } from "./chat-presets.js";
import type { ChatPreset, ChatPresetConfig, ChatPresetPage, ChatPresetVersionPage } from "./chat-presets.js";
import { validEvaluationSuiteSlug } from "./evaluation-cases.js";
import type { EvaluationSuiteOptions, EvaluationSuitePage, EvaluationSuiteVersion, EvaluationSuiteVersionPage } from "./evaluation-cases.js";
import {
  deadline, gatewayError, hasIdPrefix, isRequestId, milliseconds, object, pause, retryAfter, TokenCraftError, TokenCraftTimeoutError,
} from "./http.js";
import { validateTraceparent } from "./trace.js";
import type { OtlpTrace, RequestTraceSnapshot, TraceBaseline } from "./trace.js";
import type { RequestMetadataView } from "./types.js";
import {
  invalidWorkflowResponse, maxWorkflowFileBytes, validVersion, workflowInputs, workflowOutputPath, workflowPath,
  workflowRunDone, workflowRunPath,
} from "./workflows.js";
import type { WorkflowEndpoint, WorkflowReceipt, WorkflowRun, WorkflowUpload } from "./workflows.js";
import type { ChatToolCheckReport, ChatToolCheckSuite } from "./tool-checks.js";
import type {
  ArtifactRef, AssetInventoryOptions, AssetInventoryPage, AudioProviderResult, CallOptions, Catalog, ClientOptions, CompatibleModels, CurrentKey, GenerationAsset, ImageProviderResult, ListOptions, MeshProviderResult, ModelCatalog, ModelListOptions, ModelOffers, ProviderPath, ProviderResult, Quote, QuoteInput, QuoteOptions,
  InferenceBatch, InferenceOptions, InferenceProviderResult, InferenceRequest, Receipt, RequestEvents, RequestPage, RequestTrace, RoutePreview, RoutePreviewOptions, SubmitOptions,
  CatalogReleaseFeed, CatalogReleaseOptions, EndpointPerformance, EndpointPerformanceOptions, PerformanceEndpointInventory,
  ModelRetirementImpact, ModelRetirementImpactOptions, ModelRetirementSchedule,
  PerformanceScopeOptions, ProjectProviderDirectory, RequestHistogram, RequestHistogramOptions, RetentionTier,
  ResponseCacheActivity, ResponseCacheActivityOptions, UsageCsvOptions, UsageOptions, UsageReport, VideoProviderResult, WaitOptions,
} from "./types.js";

const inspectable = new Set(["succeeded", "failed", "canceled", "awaiting_reconciliation"]);
const catalogIdentifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

type GatewayRead<T> = { value: T; headers: Headers; status: number };
type RetryOperation = "submission" | "download" | "usage";

interface WireOptions extends CallOptions {
  auth?: boolean;
  body?: object;
  form?: FormData;
  binary?: { bytes: ArrayBuffer; contentType: string; checksum: string };
  key?: string;
  requestId?: string;
  cache?: RequestCache;
  accept?: string;
  retry?: RetryOperation;
  traceparent?: string;
  clientRef?: string;
  appRef?: string;
  webhookSubscriptionId?: string;
  cacheResponse?: boolean;
  cacheTtlSeconds?: number;
  maxCostNanos?: number;
  routingMetadata?: boolean;
}

export class TokenCraft {
  readonly #base: URL;
  readonly #apiKey?: string;
  readonly #timeout: number;
  readonly #maxAttempts: Record<RetryOperation, number>;
  readonly #fetch: typeof fetch;

  constructor(options: ClientOptions) {
    const url = new URL(options.baseUrl);
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
      throw new TypeError("Use an HTTPS gateway URL or loopback HTTP, without credentials, query, or fragment.");
    }
    if (options.apiKey !== undefined && !/^[!-~]{1,512}$/.test(options.apiKey)) {
      throw new TypeError("Supply a valid TokenCraft API key.");
    }
    url.pathname = url.pathname.replace(/\/+$/, "") + "/";
    this.#base = url;
    this.#apiKey = options.apiKey;
    this.#timeout = milliseconds(options.timeoutMs ?? 30_000, "timeoutMs");
    this.#maxAttempts = {
      submission: attemptLimit(options.submitMaxAttempts ?? 1, "submitMaxAttempts"),
      download: attemptLimit(options.downloadMaxAttempts ?? 1, "downloadMaxAttempts"),
      usage: attemptLimit(options.usageMaxAttempts ?? 1, "usageMaxAttempts"),
    };
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  catalog(options: CallOptions = {}): Promise<Catalog> {
    return this.#call("GET", "v1/catalog/offers", options);
  }

  /** Read public model additions, retirements, and alias promotions. */
  catalogReleases({ before, limit, signal }: CatalogReleaseOptions = {}): Promise<CatalogReleaseFeed> {
    if (before !== undefined && (!Number.isInteger(before) || before < 1 || before > 2_147_483_647)) {
      throw new RangeError("Supply a positive release sequence from next_before.");
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 20)) {
      throw new RangeError("Catalog release limit must be an integer from 1 to 20.");
    }
    return this.#call("GET", pathWith("v1/catalog/releases", { before: before?.toString(), limit: limit?.toString() }), {
      signal, auth: false, cache: "no-store",
    });
  }

  /** Exchange an OIDC workload assertion without using a long-lived API key. */
  async exchangeWorkloadIdentity(binding: string, subjectToken: string, options: CallOptions = {}): Promise<WorkloadIdentityToken> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(binding) || !subjectToken || subjectToken.length > 16_384) {
      throw new TypeError("Supply a configured binding and a bounded workload assertion.");
    }
    const received: unknown = await this.#call("POST", "v1/auth/workload-exchange", {
      ...options, auth: false, cache: "no-store", body: { binding, subject_token: subjectToken },
    });
    if (!object(received) || received.token_type !== "Bearer" || typeof received.access_token !== "string"
        || !/^tc_project_[0-9a-f]{64}$/.test(received.access_token)
        || typeof received.expires_at !== "string" || !Number.isFinite(Date.parse(received.expires_at))
        || typeof received.expires_in !== "number" || !Number.isInteger(received.expires_in) || received.expires_in <= 0
        || !hasIdPrefix(received.account_id, "acct_") || !hasIdPrefix(received.project_id, "proj_")
        || !hasIdPrefix(received.principal_id, "svc_") || !hasIdPrefix(received.credential_id, "pkey_")) {
      throw new TokenCraftError(200, "invalid_response", "The gateway returned an invalid workload credential.");
    }
    return received as unknown as WorkloadIdentityToken;
  }

  /** Build the browser consent URL for a registered inference app. */
  inferenceAppAuthorizationUrl(input: InferenceAppAuthorization): URL {
    validateInferenceApp(input.clientId, input.redirectUri);
    if (!/^[A-Za-z0-9_~.-]{16,128}$/.test(input.state) || !inferenceDigest.test(input.codeChallenge)) {
      throw new TypeError("Supply the app's state and S256 code challenge.");
    }
    const path = pathWith("inference/oauth/authorize", { response_type: "code", client_id: input.clientId,
      redirect_uri: input.redirectUri, state: input.state, code_challenge: input.codeChallenge, code_challenge_method: "S256" });
    return new URL(path, this.#base);
  }

  /** Exchange a one-time app authorization code. Verify callback state and issuer first. */
  async exchangeInferenceAppCode(input: InferenceAppExchange, options: CallOptions = {}): Promise<InferenceAppToken> {
    validateInferenceApp(input.clientId, input.redirectUri);
    if (!inferenceDigest.test(input.code) || !/^[A-Za-z0-9_~.-]{43,128}$/.test(input.codeVerifier)) {
      throw new TypeError("Supply a valid authorization code and PKCE verifier.");
    }
    const result: unknown = await this.#call("POST", "v1/auth/inference/token", {
      ...options, auth: false, cache: "no-store", body: { grant_type: "authorization_code", client_id: input.clientId,
        redirect_uri: input.redirectUri, code: input.code, code_verifier: input.codeVerifier },
    });
    if (!object(result) || result.client_id !== input.clientId || result.token_type !== "Bearer"
        || typeof result.access_token !== "string" || !/^tc_project_[0-9a-f]{64}$/.test(result.access_token)
        || typeof result.expires_in !== "number" || !Number.isInteger(result.expires_in)
        || result.expires_in < 1 || result.expires_in > 2_592_000
        || typeof result.expires_at !== "string" || !Number.isFinite(Date.parse(result.expires_at))
        || !hasIdPrefix(result.key_id, "pkey_")) {
      throw new TokenCraftError(200, "invalid_response", "The gateway returned an inconsistent inference app credential.");
    }
    return result as unknown as InferenceAppToken;
  }

  /** Inspect the identity and scoped usage of the API key used by this client. */
  async currentKey(options: CallOptions = {}): Promise<CurrentKey> {
    const envelope: unknown = await this.#call("GET", "v1/key", { ...options, auth: true, cache: "no-store" });
    const data = object(envelope) ? envelope.data : undefined;
    const invalid = () => new TokenCraftError(200, "invalid_response", "The gateway returned inconsistent current key metadata.");
    if (!object(data) || !hasIdPrefix(data.account_id, "acct_") || typeof data.label !== "string"
      || !Array.isArray(data.scopes) || (data.budget !== undefined && !validCurrentKeyBudget(data.budget))) throw invalid();
    const project = data.kind === "project" && hasIdPrefix(data.credential_id, "pkey_")
      && hasIdPrefix(data.project_id, "proj_") && hasIdPrefix(data.principal_id, "svc_")
      && data.api_key_ref === data.principal_id && typeof data.expires_at === "string";
    const account = data.kind === "account" && hasIdPrefix(data.credential_id, "key_")
      && data.api_key_ref === data.credential_id && data.principal_id === null
      && (data.project_id === null || hasIdPrefix(data.project_id, "proj_"));
    if (project || account) return data as unknown as CurrentKey;
    throw invalid();
  }

  /** Run a compatible buffered chat completion and retain its native request receipt. */
  async chatCompletion(input: ChatCompletionInput, options: CompatibleChatOptions = {}): Promise<ChatCompletionResult> {
    const { value } = await this.#exchange("POST", "v1/chat/completions", compatibleChatWire({ ...input, stream: false }, options),
      async (response, id) => {
        const receipt = compatibleReceipt(response, id);
        const payload: unknown = await response.json().catch((error: unknown) => {
          if (error instanceof SyntaxError) return null;
          throw error;
        });
        compatibleEnvelope(payload, receipt, "chat.completion");
        return { completion: payload as ChatCompletion, receipt };
      });
    return value;
  }

  /** Check completed tool-call turns without admitting a request or executing tools. */
  async checkChatToolCalls(suite: ChatToolCheckSuite, options: CallOptions & Pick<SubmitOptions, "clientRef"> = {}): Promise<ChatToolCheckReport> {
    return this.#call("POST", "v1/chat/tool-checks", { ...options, auth: true, cache: "no-store", body: suite });
  }

  /** Embed one or more texts and retain their native inference receipt. */
  async embeddings(input: EmbeddingInput, options: EmbeddingOptions = {}): Promise<EmbeddingResult> {
    const { value } = await this.#exchange("POST", "v1/embeddings", compatibleChatWire(input, options), async (response, id) => {
      const { requestId, location } = compatibleReceipt(response, id);
      const receipt = { requestId, location };
      const payload: unknown = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      return { embeddings: checkedEmbeddings(payload, receipt, input), receipt };
    });
    return value;
  }

  /** Synthesize speech and verify the returned WAV against the gateway digest. */
  async speech(input: SpeechInput, options: AudioOptions = {}): Promise<SpeechResult> {
    const { value } = await this.#exchange("POST", "v1/audio/speech", { ...compatibleChatWire(input, options), accept: "audio/wav" }, async (response, id) => {
      const { requestId, location } = compatibleReceipt(response, id);
      return { audio: await readSpeech(response, requestId), receipt: { requestId, location } };
    });
    return value;
  }

  /** List audio capabilities declared for offers visible to the current project credential. */
  audioModels(operation: AudioCatalogOperation, { clientRef, signal }: AudioCatalogOptions = {}): Promise<AudioModelList> {
    return this.#call("GET", pathWith(audioModelPath(operation), { client_ref: clientRef }), { auth: true, cache: "no-store", signal });
  }

  /** Read exact visible offers for one audio model or release alias. */
  audioModel(operation: AudioCatalogOperation, model: string, { clientRef, signal }: AudioCatalogOptions = {}): Promise<AudioModel> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(model)) throw new TypeError("Supply a valid catalog model alias.");
    const path = `${audioModelPath(operation)}/${encodeURIComponent(model)}`;
    return this.#call("GET", pathWith(path, { client_ref: clientRef }), { auth: true, cache: "no-store", signal });
  }

  /** Transcribe a scoped audio reference, inline base64 recording, or multipart file. */
  async transcribe(input: TranscriptionInput | TranscriptionUpload, options: AudioOptions = {}): Promise<TranscriptionResult> {
    const timestamps = requestedTimestamps(input);
    const wire = "file" in input
      ? { ...compatibleChatWire(undefined, options), form: transcriptionForm(input) }
      : compatibleChatWire(input, options);
    const { value } = await this.#exchange("POST", "v1/audio/transcriptions", wire, async (response, id) => {
      const { requestId, location } = compatibleReceipt(response, id);
      return { transcript: await readTranscription(response, requestId, timestamps), receipt: { requestId, location } };
    });
    return value;
  }

  /** Admit a compatible Responses input and return its durable background receipt. */
  async submitBackgroundResponse(input: BackgroundResponseInput, options: BackgroundResponseOptions): Promise<BackgroundResponseReceipt> {
    validateIdempotencyKey(options.idempotencyKey);
    const response = await this.#read<BackgroundResponseReceipt>("POST", "v1/responses", {
      ...compatibleChatWire({ ...input, background: true }, options), retry: "submission",
    });
    const receipt = response.value;
    if ((response.status !== 202 && response.status !== 200) || !validBackgroundResponse(receipt)
        || receipt.status !== "queued" || response.headers.get("Location") !== receipt.response_url
        || response.headers.get("TokenCraft-Request-Id") !== receipt.request_id) {
      throw new TokenCraftError(response.status, "invalid_response", "The gateway returned an inconsistent background receipt.");
    }
    return receipt;
  }

  /** Read durable status and any currently retained output. */
  backgroundResponse(id: string, options: BackgroundResponseReadOptions = {}): Promise<BackgroundResponse> {
    return this.#backgroundResponse("GET", id, options);
  }

  /** Cancel a background response before paid provider submission. */
  cancelBackgroundResponse(id: string, options: BackgroundResponseReadOptions = {}): Promise<BackgroundResponse> {
    return this.#backgroundResponse("POST", id, options);
  }

  async #backgroundResponse(method: "GET" | "POST", id: string, { clientRef, signal, routingMetadata }: BackgroundResponseReadOptions) {
    if (typeof id !== "string" || !id.startsWith("resp_") || !isRequestId(`req_${id.slice(5)}`)) {
      throw new TypeError("Supply a valid background response ID.");
    }
    const cancel = method === "POST";
    const path = pathWith(`v1/responses/${id}${cancel ? "/cancel" : ""}`, { client_ref: clientRef });
    const value = await this.#call<BackgroundResponse>(method, path, { auth: true, signal, cache: "no-store",
      requestId: `req_${id.slice(5)}`, routingMetadata: !cancel && routingMetadata });
    if (!validBackgroundResponse(value, id) || (cancel && value.status !== "cancelled")) {
      throw new TokenCraftError(200, "invalid_response", "The gateway returned an inconsistent background response.");
    }
    return value;
  }

  /** Consume an SSE completion, calling onChunk for each verified frame before the terminal marker. */
  async streamChatCompletion(input: ChatCompletionInput, onChunk: ChatChunkHandler,
    options: CompatibleChatOptions & { includeUsage?: boolean } = {}): Promise<CompatibleChatReceipt> {
    const body = { ...input, stream: true, ...(options.includeUsage && { stream_options: { include_usage: true } }) };
    const { value } = await this.#exchange("POST", "v1/chat/completions", {
      ...compatibleChatWire(body, options), accept: "text/event-stream",
    }, async (response, id, signal) => {
      const receipt = compatibleReceipt(response, id);
      await readChatStream(response, receipt, signal, onChunk);
      return receipt;
    });
    return value;
  }

  /** Queue text chat rows and retain a stable batch receipt. */
  async createChatBatch(requests: ChatBatchInput[], options: ChatBatchSubmitOptions): Promise<ChatBatch> {
    if (!Array.isArray(requests) || requests.length < 1 || requests.length > 32) throw new RangeError("Supply 1 to 32 chat batch rows.");
    validateIdempotencyKey(options.idempotencyKey);
    const suite = options.evaluationSuite && { slug: options.evaluationSuite.slug, revision: options.evaluationSuite.revision };
    if (suite && !validEvaluationBatchSuite(suite)) throw new TypeError("Supply a valid evaluation suite slug and revision.");
    const batch = await this.#call<ChatBatch>("POST", "v1/chat/batches", {
      ...compatibleChatWire({ requests, ...(suite && { evaluation_suite: suite }) }, options), retry: "submission",
    });
    const verified = checkedChatBatch(batch);
    if (suite && (verified.evaluation_suite?.slug !== suite.slug || verified.evaluation_suite.revision !== suite.revision)) {
      throw new TokenCraftError(200, "invalid_response", "The gateway returned a different evaluation suite binding.");
    }
    return verified;
  }

  async chatBatches(options: ChatBatchOptions & { before?: string; limit?: number } = {}): Promise<ChatBatchPage> {
    const { before, limit } = options;
    if (before !== undefined) chatBatchPath(before);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) throw new RangeError("limit must be an integer from 1 to 50.");
    const path = pathWith("v1/chat/batches", { before, limit: limit?.toString() });
    const page = await this.#call<ChatBatchPage>("GET", path, { ...options, auth: true, cache: "no-store" });
    if (!page || !Array.isArray(page.batches) || (page.next_cursor !== null && !hasIdPrefix(page.next_cursor, "batch_"))) {
      throw new TokenCraftError(200, "invalid_response", "The gateway returned an inconsistent chat batch page.");
    }
    for (const batch of page.batches) checkedChatBatchSummary(batch);
    return page;
  }

  async chatBatch(id: string, options: ChatBatchOptions = {}): Promise<ChatBatch> {
    const batch = await this.#call<ChatBatch>("GET", chatBatchPath(id), { ...options, auth: true, cache: "no-store" });
    return checkedChatBatch(batch, id);
  }

  /** Quote synthesis over retained replies in one chat batch. */
  async quoteChatSynthesis(id: string, input: ChatSynthesisInput, options: ChatBatchOptions = {}): Promise<ChatSynthesisQuote> {
    const quote = await this.#call<ChatSynthesisQuote>("POST", `${chatBatchPath(id)}/synthesis/quote`, {
      ...options, body: input, auth: true, cache: "no-store",
    });
    const ordinals = [...input.ordinals].sort((a, b) => a - b);
    const sources = quote?.synthesis?.sources;
    if (!/^quo_s1_[A-Za-z0-9_-]{96}$/.test(quote?.id) || quote.synthesis?.batch_id !== id || !quote.expires_at
        || quote.input?.max_total_usd_nanos !== input.max_total_usd_nanos || !Array.isArray(sources) || sources.length !== ordinals.length
        || sources.some((source, index) => source.ordinal !== ordinals[index] || !hasIdPrefix(source.request_id, "req_"))) {
      throw new TokenCraftError(200, "invalid_response", "The gateway returned an inconsistent chat synthesis quote.");
    }
    return quote;
  }

  async submitChatSynthesis(id: string, input: ChatSynthesisInput, quote: ChatSynthesisQuote, options: ChatBatchOptions & { idempotencyKey: string }): Promise<Receipt> {
    validateIdempotencyKey(options.idempotencyKey);
    return nativeReceipt(await this.#read<Receipt>("POST", `${chatBatchPath(id)}/synthesis`, {
      ...options, auth: true, body: { input, quote_id: quote.id }, key: options.idempotencyKey,
      cache: "no-store", retry: "submission",
    }));
  }

  /** Queue a typed decision. Keep the same key and input to recover admission. */
  async submitDecision(input: DecisionRequest, options: DecisionSubmitOptions): Promise<DecisionReceipt> {
    validateIdempotencyKey(options.idempotencyKey);
    const response = await this.#read<DecisionReceipt>("POST", "v1/decisions", {
      ...options, auth: true, body: input, key: options.idempotencyKey, retry: "submission",
    });
    nativeReceipt(response);
    const receipt = response.value;
    if (typeof receipt.decision_url !== "string" || receipt.decision_url.split("?", 1)[0] !== `/v1/decisions/${receipt.id}`
        || response.headers.get("Location") !== receipt.decision_url) {
      throw new TokenCraftError(response.status, "invalid_response", "The gateway returned an inconsistent decision receipt.");
    }
    return receipt;
  }

  async decision(id: string, options: CallOptions & { clientRef?: string } = {}): Promise<DecisionView> {
    if (!isRequestId(id)) throw new TypeError("Supply a valid TokenCraft request ID.");
    const path = pathWith(`v1/decisions/${id}`, { client_ref: options.clientRef });
    const value = await this.#call<DecisionView>("GET", path, { ...options, auth: true, requestId: id, cache: "no-store" });
    return checkedRequest(value, value?.id, id);
  }

  /** Queue typed field extraction. Keep the same key and input to recover admission. */
  async submitExtraction(input: ExtractionRequest, options: ExtractionSubmitOptions): Promise<ExtractionReceipt> {
    validateIdempotencyKey(options.idempotencyKey);
    const response = await this.#read<ExtractionReceipt>("POST", "v1/extractions", {
      ...options, auth: true, body: input, key: options.idempotencyKey, retry: "submission",
    });
    nativeReceipt(response);
    const receipt = response.value;
    if (typeof receipt.extraction_url !== "string" || receipt.extraction_url.split("?", 1)[0] !== `/v1/extractions/${receipt.id}`
        || response.headers.get("Location") !== receipt.extraction_url) {
      throw new TokenCraftError(response.status, "invalid_response", "The gateway returned an inconsistent extraction receipt.");
    }
    return receipt;
  }

  async extraction(id: string, options: CallOptions & { clientRef?: string } = {}): Promise<ExtractionView> {
    if (!isRequestId(id)) throw new TypeError("Supply a valid TokenCraft request ID.");
    const path = pathWith(`v1/extractions/${id}`, { client_ref: options.clientRef });
    const value = await this.#call<ExtractionView>("GET", path, { ...options, auth: true, requestId: id, cache: "no-store" });
    return checkedRequest(value, value?.id, id);
  }

  /** Rank candidate documents against a query and retain the native receipt. */
  async rerank(input: RerankInput, options: RerankOptions = {}): Promise<RerankResult> {
    const { value } = await this.#exchange("POST", "v1/rerank", compatibleChatWire(input, options), async (response, id) => {
      const receipt = compatibleReceipt(response, id);
      const payload: unknown = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      return { ranking: checkedRanking(payload, receipt, input), receipt };
    });
    return value;
  }

  async cancelQueuedChatBatch(id: string, options: ChatBatchOptions = {}): Promise<ChatBatch> {
    const batch = await this.#call<ChatBatch>("POST", `${chatBatchPath(id)}/cancel`, { ...options, auth: true, cache: "no-store" });
    return checkedChatBatch(batch, id);
  }

  /** Read scheduled retirements visible to the current project key or public callers. */
  modelRetirements({ scope, signal }: CallOptions & { scope?: "project" | "public" } = {}): Promise<ModelRetirementSchedule> {
    const scoped = scope === "project" || (scope !== "public" && this.#apiKey !== undefined);
    return this.#call("GET", scoped ? "v1/catalog/retirements/scoped" : "v1/catalog/retirements", {
      signal, auth: scoped, cache: "no-store",
    });
  }

  /** Read recent request activity for a concrete retiring model in the key's scope. */
  modelRetirementImpact(model: string, { range, clientRef, signal }: ModelRetirementImpactOptions = {}): Promise<ModelRetirementImpact> {
    if (!catalogIdentifier.test(model) || model.trim() !== model
      || (clientRef !== undefined && (!catalogIdentifier.test(clientRef) || clientRef.trim() !== clientRef))
      || (range !== undefined && range !== "7d" && range !== "30d")) {
      throw new TypeError("Supply a concrete model, optional client reference, and a 7d or 30d impact range.");
    }
    return this.#call("GET", pathWith(`v1/catalog/retirements/scoped/${encodeURIComponent(model)}/impact`, { range }),
      { auth: true, clientRef, signal, cache: "no-store" });
  }

  /** Discover models in the key's project, or the public catalog without a key. */
  models(options: ModelListOptions = {}): Promise<ModelCatalog> {
    const scoped = options.scope === "project" || (options.scope !== "public" && this.#apiKey !== undefined);
    const path = pathWith(scoped ? "v1/catalog/models/scoped" : "v1/catalog/models", modelDiscoveryQuery(options));
    return this.#call("GET", path, { signal: options.signal, auth: scoped, cache: scoped ? "no-store" : undefined });
  }

  /** Read reviewed benchmark evidence for up to eight exact model names or release aliases. */
  modelBenchmarks(models: readonly string[], options: ModelBenchmarkOptions = {}): Promise<ModelBenchmarkReport> {
    if (!Array.isArray(models) || models.length < 1 || models.length > 8
        || models.some((model) => typeof model !== "string" || !catalogIdentifier.test(model))
        || new Set(models).size !== models.length) {
      throw new TypeError("Supply one to eight distinct catalog model names.");
    }
    if (options.series !== undefined && (typeof options.series !== "string" || !catalogIdentifier.test(options.series))) {
      throw new TypeError("Supply a valid benchmark series identifier.");
    }
    const scoped = options.scope === "project" || (options.scope !== "public" && this.#apiKey !== undefined);
    if (!scoped && options.clientRef !== undefined) throw new TypeError("A client reference requires project benchmark scope.");
    const path = pathWith(scoped ? "v1/catalog/benchmarks/scoped" : "v1/catalog/benchmarks", {
      models: models.join(","), series: options.series, client_ref: options.clientRef,
    });
    return this.#call("GET", path, { signal: options.signal, auth: scoped, cache: "no-store" });
  }

  /** Discover project models and their matching chat offer profiles using the compatible list. */
  compatibleModels(options: Omit<ModelListOptions, "scope"> = {}): Promise<CompatibleModels> {
    return this.#call("GET", pathWith("v1/models", modelDiscoveryQuery(options)), {
      signal: options.signal, auth: true, cache: "no-store",
    });
  }

  /** Read the configured offers visible to the key's project for one model alias. */
  modelOffers(model: string, options: CallOptions = {}): Promise<ModelOffers> {
    return this.#readModelOffers(model, "v1/catalog/models", "offers", options);
  }

  /** Inspect catalog declarations in the credential's project and client scope. */
  projectProviderDirectory({ retentionTier, ...options }: CallOptions & { retentionTier?: RetentionTier } = {}): Promise<ProjectProviderDirectory> {
    return this.#call("GET", pathWith("v1/catalog/providers/scoped", { retention_tier: retentionTier }), {
      ...options, auth: true, cache: "no-store",
    });
  }

  /** List provider offers visible to this credential for scoped history. */
  performanceEndpoints({ clientRef, signal }: PerformanceScopeOptions = {}): Promise<PerformanceEndpointInventory> {
    return this.#call("GET", pathWith("v1/catalog/performance/endpoints", { client_ref: clientRef }), {
      signal, auth: true, cache: "no-store",
    });
  }

  /** Read observed outcomes and timing from the current provider binding. */
  endpointPerformance(model: string, offerId: string, { range, clientRef, signal }: EndpointPerformanceOptions = {}): Promise<EndpointPerformance> {
    if (typeof model !== "string" || typeof offerId !== "string" || !catalogIdentifier.test(model) || !catalogIdentifier.test(offerId)) {
      throw new TypeError("Supply valid catalog model and offer identifiers.");
    }
    const path = `v1/catalog/models/${encodeURIComponent(model)}/offers/${encodeURIComponent(offerId)}/performance`;
    return this.#call("GET", pathWith(path, { range, client_ref: clientRef }), { signal, auth: true, cache: "no-store" });
  }

  /** Discover scoped image models and workload profiles. */
  imageModels(options: CallOptions = {}): Promise<ModelCatalog> {
    return this.#call("GET", "v1/images/models", { ...options, auth: true, cache: "no-store" });
  }

  /** Read per-offer capabilities and rates for a visible image model. */
  imageEndpoints(model: string, options: CallOptions = {}): Promise<ModelOffers> {
    return this.#readModelOffers(model, "v1/images/models", "endpoints", options);
  }

  #readModelOffers(model: string, root: string, suffix: string, options: CallOptions): Promise<ModelOffers> {
    if (typeof model !== "string" || model.trim() !== model || !catalogIdentifier.test(model)) {
      throw new TypeError("Supply a valid catalog model alias.");
    }
    return this.#call("GET", `${root}/${encodeURIComponent(model)}/${suffix}`, {
      signal: options.signal, auth: true, cache: "no-store",
    });
  }

  /** Preview an image request without admitting it. */
  previewImage(input: Omit<ImageGenerationInput, "quote_id">, options: CallOptions = {}): Promise<ImageGenerationQuote> {
    return this.#call("POST", "v1/images", { ...options, auth: true, body: { ...input, dry_run: true } });
  }

  /** Admit an image generation or edit. Reuse the same key and inputs to recover admission. */
  async submitImage(input: ImageGenerationInput, options: ImageSubmitOptions): Promise<ImageGenerationReceipt> {
    validateIdempotencyKey(options.idempotencyKey);
    const response = await this.#read<ImageGenerationReceipt>("POST", "v1/images", {
      ...options, auth: true, body: input, key: options.idempotencyKey, retry: "submission",
    });
    nativeReceipt(response);
    const receipt = response.value;
    if (typeof receipt.image_url !== "string" || receipt.image_url.split("?", 1)[0] !== `/v1/images/${receipt.id}`
        || response.headers.get("Location") !== receipt.image_url) {
      throw new TokenCraftError(response.status, "invalid_response", "The gateway returned an inconsistent image receipt.");
    }
    return receipt;
  }

  /** Read image status and artifact references. Use verified artifact download for the image bytes. */
  async image(id: string, options: CallOptions & { clientRef?: string } = {}): Promise<ImageGeneration> {
    if (!isRequestId(id)) throw new TypeError("Supply a valid TokenCraft request ID.");
    const path = pathWith(`v1/images/${id}`, { client_ref: options.clientRef });
    const value = await this.#call<ImageGeneration>("GET", path, { ...options, auth: true, requestId: id, cache: "no-store" });
    return checkedRequest(value, value?.id, id);
  }

  /** Read a verified live partial PNG, advancing only beyond the supplied cursor. */
  async imagePreviewFrame(id: string, { after = 0, clientRef, signal }: CallOptions & {
    clientRef?: string; after?: number;
  } = {}): Promise<ImagePreviewFrame | null> {
    if (!isRequestId(id) || !Number.isInteger(after) || after < 0 || after > 2) {
      throw new TypeError("Supply a valid request ID and preview cursor from 0 to 2.");
    }
    const path = pathWith(`v1/images/${id}/preview`, { after: String(after), client_ref: clientRef });
    const result = await this.#exchange("GET", path,
      { signal, auth: true, requestId: id, cache: "no-store", accept: "image/png" }, async (response) => {
        if (response.status === 204) return null;
        const sequence = Number(response.headers.get("X-TokenCraft-Preview-Sequence"));
        const image = await readVerifiedContent(response, 2 * 1024 * 1024, id);
        if (image.contentType !== "image/png" || !Number.isInteger(sequence) || sequence <= after || sequence > 2) {
          throw new TokenCraftError(response.status, "invalid_artifact", "The gateway returned an invalid image preview.", id);
        }
        return { sequence, image };
      });
    return result.value;
  }

  /** Discover scoped video models and operation profiles. */
  videoModels(options: CallOptions = {}): Promise<ModelCatalog> {
    return this.#call("GET", "v1/videos/models", { ...options, auth: true, cache: "no-store" });
  }

  /** Read video capabilities and configured rates for each visible offer. */
  videoEndpoints(model: string, options: CallOptions = {}): Promise<ModelOffers> {
    return this.#readModelOffers(model, "v1/videos/models", "endpoints", options);
  }

  /** Preview a video request without admitting it. */
  previewVideo(input: Omit<VideoGenerationInput, "quote_id">, options: CallOptions = {}): Promise<VideoGenerationQuote> {
    return this.#call("POST", "v1/videos", { ...options, auth: true, body: { ...input, dry_run: true } });
  }

  /** Admit a video request. Reuse the same key and inputs to recover admission. */
  async submitVideo(input: VideoGenerationInput, options: VideoSubmitOptions): Promise<VideoGenerationReceipt> {
    validateIdempotencyKey(options.idempotencyKey);
    const response = await this.#read<VideoGenerationReceipt>("POST", "v1/videos", {
      ...options, auth: true, body: input, key: options.idempotencyKey, retry: "submission",
    });
    nativeReceipt(response);
    const receipt = response.value;
    if (typeof receipt.video_url !== "string" || receipt.video_url.split("?", 1)[0] !== `/v1/videos/${receipt.id}`
        || response.headers.get("Location") !== receipt.video_url) {
      throw new TokenCraftError(response.status, "invalid_response", "The gateway returned an inconsistent video receipt.");
    }
    return receipt;
  }

  /** Read durable video status and any verified output reference. */
  async video(id: string, { clientRef, signal }: VideoReadOptions = {}): Promise<VideoGeneration> {
    const path = videoPath(id, "", clientRef);
    const value = await this.#call<VideoGeneration>("GET", path, { signal, auth: true, requestId: id, cache: "no-store" });
    return checkedRequest(value, value?.id, id);
  }

  /** List scoped video jobs across native and dedicated admission routes. */
  async listVideos(options: ListOptions = {}): Promise<VideoHistoryPage> {
    const { after, clientRef, signal } = options;
    if (after !== undefined && !isRequestId(after)) throw new TypeError("Supply a valid video history cursor.");
    const page = await this.#call<VideoHistoryPage>("GET", pathWith("v1/videos", {
      ...historyQuery(options), after,
    }), { auth: true, cache: "no-store", signal });
    if (!Array.isArray(page?.videos) || (page.next_after !== null && !isRequestId(page.next_after))
        || page.videos.some((row) => !isRequestId(row?.id) || !hasIdPrefix(row.project_id, "proj_")
          || (clientRef !== undefined && row.client_ref !== clientRef))) {
      throw new TokenCraftError(200, "invalid_response", "The gateway returned an inconsistent video history page.");
    }
    return page;
  }

  /** Download the warm MP4 and verify it against the saved reference. */
  async downloadVideo(generation: VideoGeneration, { clientRef, signal }: VideoReadOptions = {}): Promise<VerifiedArtifact> {
    const video = generation.video;
    if (video?.content_type !== "video/mp4" || video.artifact?.slot !== 0) {
      throw new TypeError("Supply a saved MP4 video output reference.");
    }
    const reference = { ...video.artifact };
    validateArtifactRef(reference);
    const requestId = generation.id;
    const path = videoPath(requestId, "/content", clientRef);
    const { value } = await this.#exchange("GET", path, {
      auth: true, requestId, signal, cache: "no-store", accept: "video/mp4", retry: "download",
    }, (response, id) => {
      if (response.headers.get("content-type") !== "video/mp4") {
        void response.body?.cancel().catch(() => undefined);
        throw new TokenCraftError(response.status, "invalid_artifact", "The gateway artifact content type was not video/mp4.", id);
      }
      return readArtifact(response, reference, id);
    });
    return value;
  }

  /** List named chat presets in the key's project. */
  chatPresets(projectId: string, options: CallOptions & { after?: string } = {}): Promise<ChatPresetPage> {
    const { after, signal } = options;
    if (after !== undefined && !validPresetSlug(after)) throw new TypeError("Supply a valid preset cursor.");
    const path = presetPath(projectId);
    return this.#call("GET", after ? `${path}?${new URLSearchParams({ after })}` : path, { signal, auth: true, cache: "no-store" });
  }

  /** Read the current configuration or an immutable revision. */
  chatPreset(projectId: string, slug: string, options: CallOptions & { revision?: number } = {}): Promise<ChatPreset> {
    const { revision, signal } = options;
    if (revision !== undefined && !validPresetRevision(revision)) throw new TypeError("Supply a valid preset revision.");
    const path = presetPath(projectId, slug);
    return this.#call("GET", revision === undefined ? path : `${path}/versions/${revision}`, { signal, auth: true, cache: "no-store" });
  }

  chatPresetVersions(projectId: string, slug: string, options: CallOptions & { before?: number } = {}): Promise<ChatPresetVersionPage> {
    const { before, signal } = options;
    if (before !== undefined && !validPresetRevision(before)) throw new TypeError("Supply a valid preset cursor.");
    const path = `${presetPath(projectId, slug)}/versions`;
    return this.#call("GET", before === undefined ? path : `${path}?before=${before}`, { signal, auth: true, cache: "no-store" });
  }

  /** List metadata in the key's authorized evaluation suite namespace. */
  evaluationSuites(projectId: string, options: EvaluationSuiteOptions & { after?: string } = {}): Promise<EvaluationSuitePage> {
    const { accountId, clientRef, after, signal } = options;
    if (after !== undefined && !validEvaluationSuiteSlug(after)) throw new TypeError("Supply a valid evaluation suite cursor.");
    const path = evaluationSuitePath(projectId, options);
    return this.#call("GET", pathWith(path, { account_id: accountId, after }), { auth: true, clientRef, signal, cache: "no-store" });
  }

  /** Read the latest or an exact immutable revision, including its private cases. */
  evaluationSuite(projectId: string, slug: string, options: EvaluationSuiteOptions & { revision?: number } = {}): Promise<EvaluationSuiteVersion> {
    const { accountId, clientRef, revision, signal } = options;
    if (revision !== undefined && !validPresetRevision(revision)) throw new TypeError("Supply a valid evaluation suite revision.");
    const path = evaluationSuitePath(projectId, options, slug);
    return this.#call("GET", pathWith(revision === undefined ? path : `${path}/versions/${revision}`, { account_id: accountId }),
      { auth: true, clientRef, signal, cache: "no-store" });
  }

  evaluationSuiteVersions(projectId: string, slug: string, options: EvaluationSuiteOptions & { before?: number } = {}): Promise<EvaluationSuiteVersionPage> {
    const { accountId, clientRef, before, signal } = options;
    if (before !== undefined && !validPresetRevision(before)) throw new TypeError("Supply a valid evaluation suite cursor.");
    return this.#call("GET", pathWith(`${evaluationSuitePath(projectId, options, slug)}/versions`,
      { account_id: accountId, before: before?.toString() }), { auth: true, clientRef, signal, cache: "no-store" });
  }

  /** List presets using a preset-purpose management bearer. */
  managedChatPresets({ after, signal }: CallOptions & { after?: string } = {}): Promise<ChatPresetPage> {
    if (after !== undefined && !validPresetSlug(after)) throw new TypeError("Supply a valid preset cursor.");
    return this.#call("GET", pathWith(managedPresetPath(), { after }), { signal, auth: true, cache: "no-store" });
  }

  managedChatPreset(slug: string, { revision, signal }: CallOptions & { revision?: number } = {}): Promise<ChatPreset> {
    if (revision !== undefined && !validPresetRevision(revision)) throw new TypeError("Supply a valid preset revision.");
    const path = managedPresetPath(slug);
    return this.#call("GET", revision === undefined ? path : `${path}/versions/${revision}`, { signal, auth: true, cache: "no-store" });
  }

  managedChatPresetVersions(slug: string, { before, signal }: CallOptions & { before?: number } = {}): Promise<ChatPresetVersionPage> {
    if (before !== undefined && !validPresetRevision(before)) throw new TypeError("Supply a valid preset cursor.");
    return this.#call("GET", pathWith(`${managedPresetPath(slug)}/versions`, { before: before?.toString() }),
      { signal, auth: true, cache: "no-store" });
  }

  createManagedChatPreset(slug: string, config: ChatPresetConfig, { signal }: CallOptions = {}): Promise<ChatPreset> {
    managedPresetPath(slug);
    return this.#call("POST", managedPresetPath(), { signal, auth: true, cache: "no-store", body: { slug, config } });
  }

  updateManagedChatPreset(slug: string, expectedRevision: number, config: ChatPresetConfig, { signal }: CallOptions = {}): Promise<ChatPreset> {
    if (!validPresetRevision(expectedRevision)) throw new TypeError("Supply a valid expected revision.");
    return this.#call("PUT", managedPresetPath(slug), {
      signal, auth: true, cache: "no-store", body: { expected_revision: expectedRevision, config },
    });
  }

  /** List unexpired asset metadata in the key's exact project and client scope. */
  async listAssets(options: AssetInventoryOptions = {}): Promise<AssetInventoryPage> {
    const { before, limit, includeRetired, retainedOnly, clientRef, signal } = options;
    if ((before !== undefined && !hasIdPrefix(before, "asset_"))
        || (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 32))) {
      throw new TypeError("Supply an asset cursor and a limit of 1 to 32.");
    }
    const page = await this.#call<AssetInventoryPage>("GET", pathWith("v1/assets", {
      before, limit: limit?.toString(), include_retired: includeRetired?.toString(), retained_only: retainedOnly?.toString(),
    }), { auth: true, cache: "no-store", clientRef, signal });
    if (!Array.isArray(page.items) || page.items.length > (limit ?? 16)
        || (clientRef !== undefined && page.client_ref !== clientRef)
        || (page.next_before !== null && !hasIdPrefix(page.next_before, "asset_"))
        || page.items.some((item) => !hasIdPrefix(item?.id, "asset_")
          || (retainedOnly && typeof item.retained_at !== "string"))) {
      throw new TokenCraftError(200, "invalid_response", "The gateway returned an invalid asset inventory.");
    }
    return page;
  }

  /** Keep an active asset for 30 days from first retention, using the exact upload scope. */
  async retainAsset(id: string, options: CallOptions & { clientRef?: string } = {}): Promise<GenerationAsset> {
    if (!hasIdPrefix(id, "asset_")) throw new TypeError("Supply a valid asset ID.");
    const asset = await this.#call<GenerationAsset>("POST", `v1/assets/${encodeURIComponent(id)}/retain`, {
      ...options, auth: true, cache: "no-store",
    });
    if (asset?.id !== id || typeof asset.retained_at !== "string" || !Number.isFinite(Date.parse(asset.retained_at))
        || typeof asset.expires_at !== "string" || Date.parse(asset.expires_at) <= Date.parse(asset.retained_at)
        || !Number.isFinite(Date.parse(asset.expires_at))) {
      throw new TokenCraftError(200, "invalid_response", "The gateway did not acknowledge asset retention.");
    }
    return asset;
  }

  /** Prevent new requests from using an asset. Accepted requests keep their staged inputs. */
  async retireAsset(id: string, options: CallOptions & { clientRef?: string } = {}): Promise<void> {
    if (!hasIdPrefix(id, "asset_")) throw new TypeError("Supply a valid asset ID.");
    await this.#exchange("DELETE", `v1/assets/${encodeURIComponent(id)}`, { ...options, auth: true, cache: "no-store" }, async (response) => {
      if (response.status !== 204) throw new TokenCraftError(response.status, "invalid_response", "The gateway did not acknowledge asset retirement.");
    });
  }

  /** Store bytes as a private project and client-scoped input for a subsequent quote. */
  async uploadAsset(contentType: string, bytes: Uint8Array, options: CallOptions & { clientRef?: string } = {}): Promise<GenerationAsset> {
    if (!validContentType(contentType) || !(bytes instanceof Uint8Array)
        || bytes.byteLength === 0 || bytes.byteLength > 16 * 1024 * 1024) {
      throw new TypeError("Supply a media type and 1 byte to 16 MiB of asset content.");
    }
    if (options.clientRef !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(options.clientRef)) {
      throw new TypeError("Supply a valid asset client reference.");
    }
    options.signal?.throwIfAborted();
    const copy = Uint8Array.from(bytes);
    const checksum = await sha256(copy);
    const asset = await this.#call<GenerationAsset>("POST", "v1/assets", {
      ...options, auth: true, cache: "no-store", binary: { bytes: copy.buffer, contentType, checksum },
    });
    if (!hasIdPrefix(asset.id, "asset_") || asset.content_type !== contentType
        || asset.byte_length !== copy.byteLength || asset.sha256 !== checksum
        || typeof asset.expires_at !== "string" || !Number.isFinite(Date.parse(asset.expires_at))) {
      throw new TokenCraftError(201, "invalid_response", "The asset acknowledgement does not match the upload.");
    }
    return asset;
  }

  quote(input: QuoteInput, options: QuoteOptions = {}): Promise<Quote> {
    const scoped = options.scope === "project" || (options.scope !== "public" && this.#apiKey !== undefined);
    if (!scoped && (options.clientRef !== undefined || options.offerId !== undefined)) {
      throw new TypeError("Client attribution and offer pins require a project quote.");
    }
    const path = scoped ? pathWith("v1/quotes/scoped", {
      client_ref: options.clientRef, pinned_offer_id: options.offerId,
    }) : "v1/quotes";
    return this.#call("POST", path, {
      auth: scoped, body: input, signal: options.signal,
    });
  }

  submit(quote: Pick<Quote, "id" | "input" | "pinned_offer_id">, options: SubmitOptions): Promise<Receipt> {
    validateIdempotencyKey(options.idempotencyKey);
    return this.#read<Receipt>("POST", "v1/requests", {
      auth: true, key: options.idempotencyKey, signal: options.signal,
      retry: "submission",
      traceparent: options.traceparent === undefined ? undefined : validateTraceparent(options.traceparent),
      body: {
        quote_id: quote.id,
        pinned_offer_id: quote.pinned_offer_id,
        input: quote.input,
        client_ref: options.clientRef,
        app_ref: options.appRef,
        delivery: options.webhookSubscriptionId ? { webhook_subscription_id: options.webhookSubscriptionId } : undefined,
        messages: options.messages,
        image_prompt: options.imagePrompt,
        video_prompt: options.videoPrompt,
        audio_prompt: options.audioPrompt,
        mesh_prompt: options.meshPrompt,
        chat_options: options.chatOptions,
      },
    }).then(nativeReceipt);
  }

  infer(body: InferenceRequest, options: InferenceOptions): Promise<Receipt> {
    return this.#read<Receipt>("POST", "v1/inference", inferenceOptions(body, options)).then(nativeReceipt);
  }

  /** Admit a one-request public-source search on an exact reviewed offer. */
  submitWebSearch(body: WebSearchRequest, options: InferenceOptions): Promise<Receipt> {
    return this.#read<Receipt>("POST", "v1/search", inferenceOptions(body, options)).then(nativeReceipt);
  }

  submitWebFetch(body: WebFetchRequest, options: InferenceOptions): Promise<Receipt> {
    return this.#read<Receipt>("POST", "v1/web/fetch", inferenceOptions(body, options)).then(nativeReceipt);
  }

  async webFetchResult(requestId: string, options: CallOptions & { clientRef?: string } = {}): Promise<WebFetchProviderResult> {
    const value = await this.#call<WebFetchProviderResult>("GET", `${requestPath(requestId)}/result`,
      { ...options, auth: true, cache: "no-store", requestId });
    const fetch = value.result?.inference;
    const page = fetch?.page;
    if (fetch?.type !== "web_fetch" || typeof value.expires_at !== "string" || (page !== null
      && (!page || typeof page.url !== "string" || typeof page.text !== "string" || typeof page.truncated !== "boolean" || page.source !== "cached"))) {
      throw new TokenCraftError(200, "invalid_response", "The gateway did not return a web fetch result.", requestId);
    }
    return value;
  }

  async webSearchResult(requestId: string, options: CallOptions & { clientRef?: string } = {}): Promise<WebSearchProviderResult> {
    const value = await this.#call<WebSearchProviderResult>("GET", `${requestPath(requestId)}/result`,
      { ...options, auth: true, cache: "no-store", requestId });
    const search = value.result?.inference;
    if (search?.type !== "web_search" || !Array.isArray(search.results) || search.results.length > 10) {
      throw new TokenCraftError(200, "invalid_response", "The gateway did not return a web search result.", requestId);
    }
    return value;
  }

  submitInferenceBatch(requests: InferenceRequest[], options: InferenceOptions): Promise<InferenceBatch> {
    if (!Array.isArray(requests) || requests.length < 1 || requests.length > 32) {
      throw new TypeError("Supply 1 to 32 inference requests.");
    }
    return this.#call<InferenceBatch>("POST", "v1/inference/batches", inferenceOptions({ requests }, options))
      .then((batch) => checkedBatch(batch));
  }

  inferenceBatch(id: string, options: CallOptions & { clientRef?: string } = {}): Promise<InferenceBatch> {
    if (!hasIdPrefix(id, "batch_")) throw new TypeError("Supply a valid TokenCraft batch ID.");
    return this.#call<InferenceBatch>("GET", `v1/inference/batches/${id}`, { ...options, auth: true, cache: "no-store" })
      .then((batch) => checkedBatch(batch, id));
  }

  inferenceResult(requestId: string, options: CallOptions = {}): Promise<InferenceProviderResult> {
    return this.#call("GET", `${requestPath(requestId)}/result`, { ...options, auth: true, requestId });
  }

  get(requestId: string, options: CallOptions = {}): Promise<RequestTrace> {
    return this.#call<RequestTrace>("GET", requestPath(requestId), { ...options, auth: true, requestId })
      .then((trace) => checkedRequest(trace, trace.id, requestId));
  }

  /** Read a scoped digest of routing, timing, tokens, and costs. */
  async generationMetadata(requestId: string, options: CallOptions & { clientRef?: string } = {}): Promise<GenerationMetadata> {
    if (!isRequestId(requestId)) throw new TypeError("Supply a valid TokenCraft request ID.");
    const metadata = await this.#call<GenerationMetadata>("GET", `v1/generations/${requestId}`, {
      ...options, auth: true, requestId, cache: "no-store",
    });
    if (!metadata || metadata.id !== requestId || !hasIdPrefix(metadata.account_id, "acct_")
      || !hasIdPrefix(metadata.project_id, "proj_")) {
      throw new TokenCraftError(200, "invalid_response", "The generation did not match the requested TokenCraft ID and scope.", requestId);
    }
    const scope = `?account_id=${metadata.account_id}&project_id=${metadata.project_id}`;
    if (metadata.request_url !== `/v1/requests/${requestId}${scope}` || metadata.trace_url !== `/v1/requests/${requestId}/trace${scope}`) {
      throw new TokenCraftError(200, "invalid_response", "The generation returned inconsistent receipt links.", requestId);
    }
    return metadata;
  }

  events(requestId: string, options: CallOptions = {}): Promise<RequestEvents> {
    return this.#call<RequestEvents>("GET", `${requestPath(requestId)}/events`, { ...options, auth: true, requestId })
      .then((events) => checkedRequest(events, events.id, requestId));
  }

  trace(requestId: string, options: CallOptions = {}): Promise<RequestTraceSnapshot> {
    return this.#call<RequestTraceSnapshot>("GET", `${requestPath(requestId)}/trace`, { ...options, auth: true, requestId })
      .then((trace) => trace.evidence == null ? trace : checkedRequest(trace, trace.evidence.request_id, requestId));
  }

  /** Read private application labels in the original receipt and client scope. */
  requestMetadata(requestId: string, options: CallOptions & { clientRef?: string } = {}): Promise<RequestMetadataView> {
    return this.#call("GET", `${requestPath(requestId)}/metadata`, {
      ...options, auth: true, cache: "no-store", requestId,
    });
  }

  traceOtlp(requestId: string, options: CallOptions = {}): Promise<OtlpTrace> {
    return this.#call("GET", `${requestPath(requestId)}/trace/otlp`, { ...options, auth: true, requestId });
  }

  traceBaseline(requestId: string, options: CallOptions = {}): Promise<TraceBaseline> {
    return this.#call("GET", `${requestPath(requestId)}/trace/baseline`, { ...options, auth: true, requestId });
  }

  async providerPath(requestId: string, options: CallOptions = {}): Promise<ProviderPath | null> {
    const trace = await this.trace(requestId, options);
    return trace.provider_path ?? null;
  }

  previewRoute(requestId: string, options: RoutePreviewOptions = {}): Promise<RoutePreview> {
    return this.#call("POST", `${requestPath(requestId)}/route-preview`, {
      auth: true, requestId, signal: options.signal,
      body: { max_total_usd_nanos: options.maxTotalUsdNanos, preferred_providers: options.preferredProviders },
    });
  }

  result(requestId: string, options: CallOptions = {}): Promise<ProviderResult> {
    return this.#call("GET", `${requestPath(requestId)}/result`, { ...options, auth: true, requestId });
  }

  imageResult(requestId: string, options: CallOptions = {}): Promise<ImageProviderResult> {
    return this.#call("GET", `${requestPath(requestId)}/result`, { ...options, auth: true, requestId });
  }

  videoResult(requestId: string, options: CallOptions = {}): Promise<VideoProviderResult> {
    return this.#call("GET", `${requestPath(requestId)}/result`, { ...options, auth: true, requestId });
  }

  audioResult(requestId: string, options: CallOptions = {}): Promise<AudioProviderResult> {
    return this.#call("GET", `${requestPath(requestId)}/result`, { ...options, auth: true, requestId });
  }

  meshResult(requestId: string, options: CallOptions = {}): Promise<MeshProviderResult> {
    return this.#call("GET", `${requestPath(requestId)}/result`, { ...options, auth: true, requestId });
  }

  /** Read dates and restore progress without fetching retained input or output. */
  contentMetadata(requestId: string, options: CallOptions = {}): Promise<ContentMetadata> {
    return this.#call("GET", `${requestPath(requestId)}/content?metadata_only=true`, {
      ...options, auth: true, requestId, cache: "no-store",
    });
  }

  warmContent(requestId: string, options: CallOptions = {}): Promise<RetainedContent> {
    return this.#call("GET", `${requestPath(requestId)}/content`, { ...options, auth: true, requestId, cache: "no-store" });
  }

  /** Read an available archive. A cold object may return `archive_retrieval_required`. */
  retrieveContent(requestId: string, options: CallOptions = {}): Promise<RetainedContent> {
    return this.#call("POST", `${requestPath(requestId)}/content/retrieve`, {
      ...options, auth: true, requestId, cache: "no-store",
    });
  }

  async downloadArtifact(requestId: string, artifact: ArtifactRef, options: DownloadOptions = {}): Promise<VerifiedArtifact> {
    const reference = { ...artifact };
    validateArtifactRef(reference);
    const location = options.location ?? "warm";
    if (location !== "warm" && location !== "archived") throw new TypeError("Use warm or archived artifact storage.");
    const prefix = location === "archived" ? "content/artifacts" : "artifacts";
    const { value } = await this.#exchange("GET", `${requestPath(requestId)}/${prefix}/${reference.slot}`, {
      auth: true, requestId, signal: options.signal, cache: "no-store", accept: "application/octet-stream", retry: "download",
    }, (response, id) => readArtifact(response, reference, id));
    return value;
  }

  cancel(requestId: string, options: CallOptions = {}): Promise<RequestTrace> {
    return this.#call<RequestTrace>("POST", `${requestPath(requestId)}/cancel`, { ...options, auth: true, requestId, body: {} })
      .then((trace) => checkedRequest(trace, trace.id, requestId));
  }

  async list(options: ListOptions = {}): Promise<RequestPage> {
    const { client_ref, ...query } = historyQuery(options);
    const page = await this.#call<RequestPage>("GET", pathWith("v1/requests", {
      client_ref, after: options.after, ...query,
    }), { auth: true, cache: "no-store", signal: options.signal });
    if (options.diagnostic && page.diagnostic !== options.diagnostic) {
      throw new Error("The gateway did not confirm the requested diagnostic filter.");
    }
    return page;
  }

  /** List opaque conversation groups of scoped chat receipts. */
  requestSessions(options: RequestSessionOptions = {}): Promise<RequestSessionList> {
    return this.#readSessions("v1/requests/sessions", options);
  }

  /** Read a session's exact window totals and paged request receipts. */
  requestSession(id: string, options: RequestSessionOptions = {}): Promise<RequestSessionDetail> {
    if (!/^ses_[0-9a-f]{64}$/.test(id)) throw new TypeError("Supply an opaque session ID from requestSessions.");
    return this.#readSessions(`v1/requests/sessions/${id}`, options);
  }

  #readSessions<T>(path: string, { clientRef, from, to, limit, after, signal }: RequestSessionOptions): Promise<T> {
    if (after !== undefined && (from === undefined || to === undefined)) {
      throw new TypeError("Repeat the session window's from and to bounds when paging.");
    }
    return this.#call("GET", pathWith(path, { client_ref: clientRef, from, to, after, limit: limit?.toString() }), {
      auth: true, cache: "no-store", signal,
    });
  }

  /** Count matching requests by UTC admission date and current status. */
  requestHistogram(options: RequestHistogramOptions = {}): Promise<RequestHistogram> {
    return this.#call("GET", pathWith("v1/requests/histogram", historyQuery(options)), {
      auth: true, cache: "no-store", signal: options.signal,
    });
  }

  /** Report recorded outcomes and cost coverage by UTC admission day and active route. */
  routerActivity(router: ChatRouter, { from, to, clientRef, signal }: RouterActivityOptions = {}): Promise<RouterActivity> {
    return this.#call("GET", pathWith("v1/requests/router-activity", { router, from, to, client_ref: clientRef }), {
      auth: true, cache: "no-store", signal,
    });
  }

  /** List inference credential metadata using a management bearer. */
  managedInferenceKeys(options: ManagedInferenceKeyListOptions = {}): Promise<ManagedInferenceKeyPage> {
    const { before, limit, signal } = options;
    if (before !== undefined) managedKeyPath(before);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      throw new RangeError("Credential inventory limit must be an integer from 1 to 100.");
    }
    return this.#call("GET", pathWith("v1/management/inference-keys", { before, limit: limit?.toString() }), {
      auth: true, cache: "no-store", signal,
    });
  }

  issueManagedInferenceKey(input: ManagedInferenceKeyInput, options: ManagedInferenceKeyWriteOptions): Promise<ManagedInferenceKeyReceipt> {
    return this.#managementIssuance("v1/management/inference-keys", input, options);
  }

  rotateManagedInferenceKey(id: string, input: { expires_in_days?: number },
    options: ManagedInferenceKeyWriteOptions): Promise<ManagedInferenceKeyReceipt> {
    return this.#managementIssuance(`${managedKeyPath(id)}/rotate`, input, options);
  }

  async revokeManagedInferenceKey(id: string, options: CallOptions = {}): Promise<void> {
    await this.#exchange("DELETE", managedKeyPath(id), { ...options, auth: true, cache: "no-store" }, async (response) => {
      if (response.status !== 204) throw new TokenCraftError(response.status, "invalid_response", "The gateway did not confirm credential revocation.");
    });
  }

  async #managementIssuance(path: string, body: object, options: ManagedInferenceKeyWriteOptions): Promise<ManagedInferenceKeyReceipt> {
    validateIdempotencyKey(options.idempotencyKey);
    const response = await this.#read<ManagedInferenceKeyReceipt>("POST", path, {
      ...options, auth: true, cache: "no-store", body, retry: "submission", key: options.idempotencyKey,
    });
    return checkedManagedReceipt(response.value, response.status);
  }

  analyticsMetadata(options: CallOptions = {}): Promise<AnalyticsMetadata> {
    return this.#call("GET", "v1/analytics/meta", { ...options, auth: true, cache: "no-store" });
  }

  /** Run a Usage configuration. Pin the returned dates before paging across UTC midnight. */
  queryAnalytics(spec: AnalyticsReportSpec, options: AnalyticsOptions = {}): Promise<UsageReport> {
    const { after, limit, signal, classification } = options;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 92)) {
      throw new RangeError("Analytics limit must be an integer from 1 to 92.");
    }
    return this.#call("POST", "v1/analytics/query", {
      auth: true, cache: "no-store", retry: "usage", body: { spec, after, limit, classification }, signal,
    });
  }

  async usage(options: UsageOptions = {}): Promise<UsageReport> {
    const { limit } = options;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 92)) {
      throw new RangeError("Usage limit must be an integer from 1 to 92.");
    }
    return this.#call("GET", pathWith("v1/usage", {
      ...usageParams(options), after: options.after, limit: limit?.toString(),
    }), { auth: true, cache: "no-store", retry: "usage", signal: options.signal });
  }

  /** Read successful exact-response reuse observed for this credential. */
  responseCacheActivity(options: ResponseCacheActivityOptions = {}): Promise<ResponseCacheActivity> {
    const { group_by: _group, secondary_group_by: _secondaryGroup, ...filters } = usageParams(options);
    return this.#call("GET", pathWith("v1/usage/response-cache", filters), {
      auth: true, cache: "no-store", retry: "usage", signal: options.signal,
    });
  }

  /** Download the complete filtered Usage report as UTF-8 CSV in the key's scope. */
  async usageCsv(options: UsageCsvOptions = {}): Promise<string> {
    const { value } = await this.#exchange("GET", pathWith("v1/usage.csv", usageParams(options)), {
      auth: true, cache: "no-store", retry: "usage", signal: options.signal, accept: "text/csv",
    }, readUsageCsv);
    return value;
  }

  /** Use an application key issued by this published workflow. */
  workflow(projectId: string, workflowId: string): WorkflowEndpoint {
    const path = workflowPath(projectId, workflowId);
    const runPath = (runId: string) => workflowRunPath(path, runId);
    const privateCall = { auth: true, cache: "no-store" } as const;
    return {
      contract: (options = {}) => this.#call("GET", `${path}/openapi.json`, { ...options, ...privateCall }),
      upload: async (contentType, bytes, options = {}) => {
        if (typeof contentType !== "string" || !validContentType(contentType)
            || !(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maxWorkflowFileBytes) {
          throw new TypeError("Supply a media type and 1 byte to 32 MiB of file content.");
        }
        options.signal?.throwIfAborted();
        const copy = Uint8Array.from(bytes);
        const checksum = await sha256(copy);
        const upload = await this.#call<WorkflowUpload>("POST", `${path}/uploads`, {
          ...options, ...privateCall, binary: { bytes: copy.buffer, contentType, checksum },
        });
        if (!hasIdPrefix(upload.upload_id, "wfu_") || typeof upload.expires_at !== "string") {
          throw invalidWorkflowResponse(201);
        }
        return upload;
      },
      invoke: async (inputs, options) => {
        validateIdempotencyKey(options.idempotencyKey);
        if (options.reuseRunId !== undefined) runPath(options.reuseRunId);
        const receipt = await this.#call<WorkflowReceipt>("POST", `${path}/runs`, {
          ...privateCall, signal: options.signal, key: options.idempotencyKey, retry: "submission",
          body: { inputs: workflowInputs(inputs), client_ref: options.clientRef, reuse_run_id: options.reuseRunId },
        });
        if (!hasIdPrefix(receipt.id, "wfr_") || receipt.status_url !== `/${runPath(receipt.id)}`
            || !validVersion(receipt.workflow_version) || typeof receipt.replayed !== "boolean") {
          throw invalidWorkflowResponse(receipt.replayed === true ? 200 : 202);
        }
        return receipt;
      },
      get: async (runId, options = {}) => {
        const run = await this.#call<WorkflowRun>("GET", runPath(runId), { ...options, ...privateCall, requestId: runId });
        workflowRunDone(run, runId);
        return run;
      },
      wait: (runId, options = {}) => this.#poll<WorkflowRun>(
        runPath(runId), runId, options, (run) => workflowRunDone(run, runId),
      ),
      cancel: async (runId, options = {}) => {
        await this.#exchange("POST", `${runPath(runId)}/cancel`, { ...options, ...privateCall, requestId: runId },
          async (response) => {
            if (response.status !== 204) throw invalidWorkflowResponse(response.status, runId);
          });
      },
      downloadOutput: async (runId, name, options = {}) => {
        const { value } = await this.#exchange("GET", workflowOutputPath(runPath(runId), name), {
          ...options, ...privateCall, requestId: runId, accept: "application/octet-stream", retry: "download",
        }, (response) => readVerifiedContent(response, maxWorkflowFileBytes, runId));
        return value;
      },
    };
  }

  async wait(requestId: string, options: WaitOptions = {}): Promise<RequestTrace> {
    return this.#poll<RequestTrace>(requestPath(requestId), requestId, options, (trace) => {
      checkedRequest(trace, trace.id, requestId);
      if (inspectable.has(trace.status)) return true;
      if (trace.status === "queued" || trace.status === "running") return false;
      throw new TokenCraftError(200, "invalid_response", "The gateway returned an unknown request status.", requestId);
    });
  }

  async #poll<T>(path: string, requestId: string, options: WaitOptions, done: (value: T) => boolean): Promise<T> {
    const interval = milliseconds(options.pollIntervalMs ?? 750, "pollIntervalMs");
    const timeout = milliseconds(options.timeoutMs ?? 60_000, "timeoutMs");
    const poll = deadline(options.signal, timeout, () => requestId);
    try {
      let validator: string | null = null;
      for (;;) {
        let suggestedDelay = 0;
        try {
          const { value, headers }: GatewayRead<T | null> = await this.#read<T>(
            "GET", path, { signal: poll.signal, auth: true, requestId, cache: "no-store" }, validator,
          );
          if (value) {
            if (done(value)) return value;
            validator = headers.get("etag");
          }
          suggestedDelay = retryAfter(headers) ?? 0;
        } catch (error) {
          poll.signal.throwIfAborted();
          const interrupted = error instanceof TokenCraftError && error.status === 0 && error.code === "transport_error";
          if (!interrupted && !(error instanceof TokenCraftTimeoutError)) throw error;
        }
        await pause(Math.min(timeout, Math.max(interval, suggestedDelay)), poll.signal);
      }
    } finally {
      poll.close();
    }
  }

  async #call<T>(method: string, path: string, options: WireOptions): Promise<T> {
    return (await this.#read<T>(method, path, options)).value;
  }

  #read<T>(method: string, path: string, options: WireOptions): Promise<GatewayRead<T>>;
  #read<T>(method: string, path: string, options: WireOptions, validator: string | null): Promise<GatewayRead<T | null>>;
  #read<T>(method: string, path: string, options: WireOptions, validator?: string | null): Promise<GatewayRead<T | null>> {
    return this.#exchange(method, path, options, async (response, requestId) => {
      const payload: unknown = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      if (!object(payload)) throw new TokenCraftError(response.status, "invalid_response", "The gateway did not return a JSON object.", requestId);
      return payload as T;
    }, validator);
  }

  #exchange<T>(method: string, path: string, options: WireOptions,
    consume: (response: Response, id: string | undefined, signal: AbortSignal) => Promise<T>): Promise<GatewayRead<T>>;
  #exchange<T>(method: string, path: string, options: WireOptions,
    consume: (response: Response, id: string | undefined, signal: AbortSignal) => Promise<T>, validator: string | null | undefined): Promise<GatewayRead<T | null>>;
  async #exchange<T>(method: string, path: string, options: WireOptions,
    consume: (response: Response, id: string | undefined, signal: AbortSignal) => Promise<T>, validator?: string | null): Promise<GatewayRead<T | null>> {
    const { auth, body, form, binary, key, requestId, signal, cache, accept, retry, traceparent, clientRef, appRef, webhookSubscriptionId } = options;
    const headers = new Headers({ Accept: accept ?? "application/json" });
    if (auth) {
      if (!this.#apiKey) throw new TokenCraftError(0, "missing_key", "This operation requires a TokenCraft API key.", requestId);
      headers.set("Authorization", `Bearer ${this.#apiKey}`);
    }
    if (binary) {
      headers.set("Content-Type", binary.contentType);
      headers.set("X-TokenCraft-Content-Sha256", binary.checksum);
    } else if (body) {
      headers.set("Content-Type", "application/json");
    }
    if (key) headers.set("Idempotency-Key", key);
    if (clientRef !== undefined) headers.set("X-TokenCraft-Client-Ref", clientRef);
    if (appRef !== undefined) headers.set("X-TokenCraft-App-Ref", appRef);
    if (webhookSubscriptionId !== undefined) headers.set("X-TokenCraft-Webhook-Subscription-Id", webhookSubscriptionId);
    if (options.cacheTtlSeconds !== undefined) headers.set("X-TokenCraft-Cache-TTL", String(options.cacheTtlSeconds));
    else if (options.cacheResponse) headers.set("X-TokenCraft-Cache", "true");
    if (options.routingMetadata) headers.set("X-TokenCraft-Routing-Metadata", "enabled");
    if (options.maxCostNanos !== undefined) headers.set("X-TokenCraft-Max-Cost-Nanos", String(options.maxCostNanos));
    if (traceparent !== undefined) headers.set("traceparent", traceparent);
    if (typeof validator === "string") headers.set("If-None-Match", validator);
    const encoded = form ?? binary?.bytes ?? (body === undefined ? undefined : JSON.stringify(body));
    const maxAttempts = retry ? this.#maxAttempts[retry] : 1;
    const polling = validator !== undefined;
    let id = requestId;
    const request = deadline(signal, this.#timeout, () => id);
    try {
      for (let attempt = 1; ; attempt++) {
        request.signal.throwIfAborted();
        let receivedHeaders = false;
        try {
          const response = await this.#fetch(new URL(path, this.#base), {
            method, headers: new Headers(headers), body: encoded,
            signal: request.signal, credentials: "omit", redirect: "error", cache,
          });
          receivedHeaders = true;
          const observedId = ["tokencraft-request-id", "x-request-id"]
            .map((name) => response.headers.get(name)).find(isRequestId);
          if (observedId) id = observedId;
          request.signal.throwIfAborted();
          const delay = response.status === 429 || response.status === 503 ? retryAfter(response.headers) : undefined;
          if (response.status === 304 && typeof validator === "string") {
            return { value: null, headers: response.headers, status: response.status };
          }
          if (delay !== undefined && (polling || attempt < maxAttempts)) {
            void response.body?.cancel().catch(() => {});
            if (polling) return { value: null, headers: response.headers, status: response.status };
            await pause(Math.min(delay, this.#timeout), request.signal);
            continue;
          }
          if (!response.ok) {
            throw await gatewayError(response, request.signal, id);
          }
          const value = await consume(response, id, request.signal);
          request.signal.throwIfAborted();
          return { value, headers: response.headers, status: response.status };
        } catch (error) {
          const submissionInterrupted = retry === "submission" && error instanceof TypeError;
          const downloadInterrupted = retry === "download"
            && (receivedHeaders ? error instanceof ArtifactTransferError : error instanceof TypeError);
          if (attempt >= maxAttempts || !(submissionInterrupted || downloadInterrupted)) throw error;
          await pause(Math.min(100 * 2 ** (attempt - 1), 1000), request.signal);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      // An expired detail read can still report the known HTTP status.
      if (error instanceof TokenCraftError && error.status >= 300) throw error;
      request.signal.throwIfAborted();
      if (error instanceof TokenCraftError) throw error;
      const cause = error instanceof ArtifactTransferError ? error.cause : error;
      throw new TokenCraftError(0, "transport_error", "Could not reach the TokenCraft gateway.", id, { cause });
    } finally {
      request.close();
    }
  }
}

function inferenceOptions(body: object, options: InferenceOptions): WireOptions {
  validateIdempotencyKey(options.idempotencyKey);
  return {
    ...options, body, auth: true, cache: "no-store", key: options.idempotencyKey, retry: "submission",
    traceparent: options.traceparent === undefined ? undefined : validateTraceparent(options.traceparent),
  };
}

function validBackgroundResponse(value: BackgroundResponseReceipt | BackgroundResponse, expectedId?: string) {
  return value?.object === "response" && value.background === true
    && isRequestId(value.request_id) && hasIdPrefix(value.project_id, "proj_")
    && value.id === `resp_${value.request_id.slice(4)}` && (expectedId === undefined || value.id === expectedId)
    && typeof value.response_url === "string" && value.response_url.split("?", 1)[0] === `/v1/responses/${value.id}`
    && value.status_url === `/v1/requests/${value.request_id}`;
}

function compatibleChatWire(body: object | undefined, options: CompatibleChatOptions): WireOptions {
  if (options.idempotencyKey !== undefined) validateIdempotencyKey(options.idempotencyKey);
  const { maxCostNanos, cacheTtlSeconds } = options;
  if (maxCostNanos !== undefined && (!Number.isSafeInteger(maxCostNanos) || maxCostNanos < 0 || maxCostNanos > 1_000_000_000_000)) {
    throw new RangeError("maxCostNanos must be an integer from 0 to 1,000,000,000,000.");
  }
  if (cacheTtlSeconds !== undefined && (!Number.isSafeInteger(cacheTtlSeconds) || cacheTtlSeconds < 1 || cacheTtlSeconds > 300)) {
    throw new RangeError("cacheTtlSeconds must be an integer from 1 to 300.");
  }
  return {
    ...options, body, auth: true, cache: "no-store", key: options.idempotencyKey,
    traceparent: options.traceparent === undefined ? undefined : validateTraceparent(options.traceparent),
  };
}

function validCurrentKeyBudget(budget: unknown) {
  if (!object(budget)) return false;
  const { limit_usd_nanos: limit, period, resets_at: reset } = budget;
  const optionalNanos = (value: unknown) => value === undefined || (typeof value === "string" && /^\d+$/.test(value));
  return (limit === null || (typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0))
    && (period === "lifetime" ? reset === null : (period === "daily" || period === "weekly" || period === "monthly")
      && typeof reset === "string" && Number.isFinite(Date.parse(reset)))
    && optionalNanos(budget.reserved_usd_nanos) && optionalNanos(budget.remaining_usd_nanos);
}

function checkedBatch(batch: InferenceBatch, expectedId?: string): InferenceBatch {
  if (!hasIdPrefix(batch.id, "batch_") || (expectedId !== undefined && batch.id !== expectedId)
    || batch.status_url !== `/v1/inference/batches/${batch.id}`) {
    throw new TokenCraftError(200, "invalid_response", "The gateway returned an inconsistent inference batch.");
  }
  return batch;
}

function chatBatchPath(id: string): string {
  if (!hasIdPrefix(id, "batch_")) throw new TypeError("Supply a valid TokenCraft batch ID.");
  return `v1/chat/batches/${id}`;
}

function validEvaluationBatchSuite(value: unknown) {
  return object(value) && validEvaluationSuiteSlug(value.slug)
    && typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision > 0;
}

function checkedChatBatchSummary(batch: ChatBatchSummary, expectedId?: string) {
  const [path, account, project] = typeof batch?.status_url === "string"
    ? batch.status_url.split(/\?account_id=|&project_id=/) : [];
  if (!batch || !hasIdPrefix(batch.id, "batch_") || (expectedId !== undefined && batch.id !== expectedId)
    || path !== `/v1/chat/batches/${batch.id}` || !hasIdPrefix(account, "acct_") || !hasIdPrefix(project, "proj_")
    || (batch.evaluation_suite !== undefined && !validEvaluationBatchSuite(batch.evaluation_suite))
    || batch.status_url !== `${path}?account_id=${account}&project_id=${project}`) {
    throw new TokenCraftError(200, "invalid_response", "The gateway returned an inconsistent chat batch receipt.");
  }
  return `?account_id=${account}&project_id=${project}`;
}

function checkedChatBatch(batch: ChatBatch, expectedId?: string): ChatBatch {
  const scope = checkedChatBatchSummary(batch, expectedId);
  if (!Array.isArray(batch.items) || batch.items.some((item) => !object(item) || (item.request_id === null ? item.status_url !== null
    : !isRequestId(item.request_id) || item.status_url !== `/v1/requests/${item.request_id}${scope}`))) {
    throw new TokenCraftError(200, "invalid_response", "The gateway returned inconsistent chat batch row receipts.");
  }
  return batch;
}

function nativeReceipt({ value: receipt, headers, status }: GatewayRead<Receipt>): Receipt {
  const headerId = headers.get("TokenCraft-Request-Id");
  if ((status !== 200 && status !== 202)
    || !isRequestId(receipt.id)
    || !hasIdPrefix(receipt.project_id, "proj_")
    || receipt.status_url !== `/v1/requests/${receipt.id}`
    || (headerId !== null && headerId !== receipt.id)) {
    throw new TokenCraftError(status, "invalid_response", "The gateway returned an inconsistent native request receipt.");
  }
  return receipt;
}

function attemptLimit(attempts: number, option: string): number {
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 8) {
    throw new RangeError(`${option} must be an integer from 1 to 8.`);
  }
  return attempts;
}

function validateIdempotencyKey(key: string): void {
  if (typeof key !== "string" || key.length < 8 || key.length > 128 || /[^A-Za-z0-9._:-]/.test(key)) {
    throw new TypeError("Idempotency keys must have 8–128 ASCII letters, numbers, or . _ : -.");
  }
}

function videoPath(id: string, suffix: "" | "/content", clientRef?: string): string {
  if (!isRequestId(id)) throw new TypeError("Supply a valid TokenCraft request ID.");
  return pathWith(`v1/videos/${id}${suffix}`, { client_ref: clientRef });
}

function requestPath(id: string): string {
  if (!isRequestId(id)) throw new TypeError("Supply a valid TokenCraft request ID.");
  return `v1/requests/${id}`;
}

function checkedRequest<T>(value: T, observedId: unknown, requestId: string): T {
  if (observedId !== requestId) {
    throw new TokenCraftError(200, "invalid_response", "The response did not match the requested TokenCraft ID.", requestId);
  }
  return value;
}

function usageParams(options: UsageCsvOptions) {
  return {
    client_ref: options.clientRef, from: options.from, to: options.to,
    group_by: options.groupBy, secondary_group_by: options.secondaryGroupBy,
    model: options.model, provider: options.provider, app_ref: options.appRef,
    api_key_ref: options.apiKeyRef, credential_id: options.credentialId,
  };
}

async function readUsageCsv(response: Response, requestId: string | undefined): Promise<string> {
  const limit = 8 * 1024 * 1024;
  const invalid = () => new TokenCraftError(response.status, "invalid_usage_csv", "The gateway returned an invalid Usage CSV file.", requestId);
  const mime = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (response.status !== 200 || mime !== "text/csv" || !response.body || Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => undefined);
    throw invalid();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw invalid();
      text += decoder.decode(value, { stream: true });
    }
    finished = true;
    if (!bytes) throw invalid();
    return text + decoder.decode();
  } catch (error) {
    if (error instanceof TypeError) throw invalid();
    throw error;
  } finally {
    if (!finished) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function modelDiscoveryQuery(options: Omit<ModelListOptions, "scope">) {
  const { region, zdr, modelAuthors, arch } = options;
  if (region !== undefined && (typeof region !== "string" || region.length < 2 || region.length > 32
      || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(region))) {
    throw new TypeError("Supply an exact lowercase catalog region identifier.");
  }
  if (zdr !== undefined && typeof zdr !== "boolean") throw new TypeError("The ZDR filter must be true or false.");
  const metadataId = (value: unknown) =>
    typeof value === "string" && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
  if (modelAuthors !== undefined && (!Array.isArray(modelAuthors) || modelAuthors.length > 16
      || new Set(modelAuthors).size !== modelAuthors.length || !modelAuthors.every(metadataId))) {
    throw new TypeError("Supply up to sixteen distinct lowercase model author IDs.");
  }
  if (arch !== undefined && !metadataId(arch)) throw new TypeError("Supply an exact lowercase model family ID.");
  return {
    q: options.q,
    input_modalities: options.inputModalities?.length ? options.inputModalities.join(",") : undefined,
    output_modalities: options.outputModalities?.length ? options.outputModalities.join(",") : undefined,
    operation: options.operation,
    features: options.features?.length ? options.features.join(",") : undefined,
    provider: options.provider,
    model_authors: modelAuthors?.length ? modelAuthors.join(",") : undefined,
    arch,
    region,
    zdr: zdr?.toString(),
    retention_tier: options.retentionTier,
    context: options.context?.toString(),
    min_completion_tokens: options.minCompletionTokens?.toString(),
    supported_parameters: options.supportedParameters?.length ? options.supportedParameters.join(",") : undefined,
    quantizations: options.quantizations?.length ? options.quantizations.join(",") : undefined,
    sort: options.sort,
    limit: options.limit?.toString(),
    offset: options.offset?.toString(),
  };
}

function historyQuery(options: RequestHistogramOptions) {
  return {
    client_ref: options.clientRef, app_ref: options.appRef, trace_id: options.traceId,
    model: options.model, provider: options.provider, status: options.status, cost_state: options.costState,
    from: options.from, to: options.to, diagnostic: options.diagnostic,
    api_key_ref: options.apiKeyRef, credential_id: options.credentialId,
    api_key_unattributed: options.apiKeyUnattributed ? "true" : undefined,
    app_unattributed: options.appUnattributed ? "true" : undefined,
    client_unattributed: options.clientUnattributed ? "true" : undefined,
    exact_model: options.exactModel ? "true" : undefined,
  };
}

function evaluationSuitePath(projectId: string, { accountId, clientRef }: EvaluationSuiteOptions, slug?: string) {
  if (!hasIdPrefix(projectId, "proj_")
    || (accountId !== undefined && !hasIdPrefix(accountId, "acct_"))
    || (clientRef !== undefined && (clientRef !== clientRef.trim() || !catalogIdentifier.test(clientRef)))
    || (slug !== undefined && !validEvaluationSuiteSlug(slug))) {
    throw new TypeError("Supply a valid evaluation suite project, optional account and client, and suite slug.");
  }
  return `v1/projects/${projectId}/evaluation-suites${slug === undefined ? "" : `/${slug}`}`;
}

function pathWith(path: string, values: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== undefined) query.set(key, value);
  return query.size ? `${path}?${query}` : path;
}
