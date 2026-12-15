/**
 * A small client for the bundled slskd's HTTP API. slskd listens on 127.0.0.1 only, and
 * NaviClean authenticates with an API key it generated itself.
 */

export type SlskdFile = {
  filename: string;
  size: number;
  extension?: string;
  bitRate?: number | null;
  bitDepth?: number | null;
  sampleRate?: number | null;
  length?: number | null;
  isVariableBitRate?: boolean | null;
  isLocked?: boolean;
};

export type SlskdSearchResponse = {
  username: string;
  fileCount: number;
  files: SlskdFile[];
  hasFreeUploadSlot: boolean;
  queueLength: number;
  uploadSpeed: number;
  lockedFileCount?: number;
};

export type SlskdSearch = {
  id: string;
  isComplete: boolean;
  state: string;
  responseCount: number;
  fileCount: number;
};

export type SlskdTransfer = {
  id: string;
  username: string;
  direction: string;
  filename: string;
  size: number;
  state: string;
  stateDescription?: string;
  requestedAt?: string | null;
  enqueuedAt?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  bytesTransferred: number;
  averageSpeed: number;
  percentComplete: number;
  placeInQueue?: number | null;
  exception?: string | null;
};

/** GET /transfers/uploads and /transfers/downloads group transfers by user, then by directory. */
export type SlskdUserTransfers = {
  username: string;
  directories: Array<{ directory: string; fileCount: number; files: SlskdTransfer[] }>;
};

export type SlskdApplicationState = {
  server?: { isConnected?: boolean; isConnecting?: boolean; isLoggedIn?: boolean; isLoggingIn?: boolean; state?: string };
  shares?: { scanning?: boolean; ready?: boolean; faulted?: boolean; directories?: number; files?: number };
};

export class SlskdError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
  }
}

export class SlskdClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string
  ) {}

  application() {
    return this.request<SlskdApplicationState>("GET", "/application");
  }

  startSearch(body: {
    id: string;
    searchText: string;
    searchTimeout: number;
    responseLimit: number;
    fileLimit: number;
    filterResponses: boolean;
    minimumResponseFileCount: number;
  }) {
    return this.request<SlskdSearch>("POST", "/searches", body);
  }

  search(id: string) {
    return this.request<SlskdSearch>("GET", `/searches/${encodeURIComponent(id)}`);
  }

  searchResponses(id: string) {
    return this.request<SlskdSearchResponse[]>("GET", `/searches/${encodeURIComponent(id)}/responses`);
  }

  deleteSearch(id: string) {
    return this.request<void>("DELETE", `/searches/${encodeURIComponent(id)}`);
  }

  enqueueDownload(username: string, file: { filename: string; size: number }) {
    return this.request<{ enqueued?: SlskdTransfer[]; failed?: unknown[] }>(
      "POST",
      `/transfers/downloads/${encodeURIComponent(username)}`,
      [file]
    );
  }

  download(username: string, id: string) {
    return this.request<SlskdTransfer>("GET", `/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(id)}`);
  }

  /** Cancels a download and forgets it, so it no longer shows in slskd's transfer list. */
  removeDownload(username: string, id: string) {
    return this.request<void>("DELETE", `/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(id)}?remove=true`);
  }

  uploads() {
    return this.request<SlskdUserTransfers[]>("GET", "/transfers/uploads");
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/v0${path}`, {
        method,
        headers: {
          "X-API-Key": this.apiKey,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" })
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000)
      });
    } catch (error) {
      throw new SlskdError(`The Soulseek client is not answering: ${(error as Error).message}`, null);
    }

    const text = await response.text();
    if (!response.ok) {
      throw new SlskdError(`Soulseek client returned HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`, response.status);
    }
    if (!text) {
      return undefined as T;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }
}
