import { EventEmitter } from 'eventemitter3';

export interface OddSocketsToken {
  token: string;
  expiresAt?: string | number;
  exp?: number;
  baseUrl?: string;
}

export type OddSocketsTokenProvider = () => Promise<OddSocketsToken | string>;

export interface OddSocketsConfig {
  /** Your OddSockets API key. Omit when authenticating with a tokenProvider instead. */
  apiKey?: string;
  /**
   * Async callback returning a fresh minted realtime token, used INSTEAD of an apiKey
   * by game clients that exchange a player JWT for a short-lived scoped token via the
   * OddSockets /v1/token front door. Called before every (re)connect and again shortly
   * before the token expires. (FEAT-2026-0824-0040)
   */
  tokenProvider?: OddSocketsTokenProvider;
  /** Refresh a minted token this many milliseconds before it expires. Default 120000. */
  tokenRefreshLeadMs?: number;
  managerUrl?: string;
  userId?: string;
  options?: any;
  autoConnect?: boolean;
  /** Default options for peer links, including links other players open. */
  peer?: PeerOptions;
}

export interface WorkerInfo {
  workerId: string;
  workerUrl: string;
}

export interface UsageStats {
  /** Monthly active users, or null if the server can't compute it yet. */
  mau: number | null;
  /** Daily active users, or null. */
  dau: number | null;
  /** Total messages published, or null. */
  totalMessages: number | null;
  /** Error rate (0-1), or null. */
  errorRate: number | null;
  ownerScope: string;
  detail: Record<string, unknown> | null;
  timestamp: string;
}

export interface SessionInfo {
  isExisting?: boolean;
  ageMs?: number;
  workerId?: string;
}

export interface MessageOptions {
  ttl?: number;
  metadata?: Record<string, any>;
}

export interface SubscriptionOptions {
  maxHistory?: number;
  retainHistory?: boolean;
  enablePresence?: boolean;
}

export interface HistoryOptions {
  count?: number;
  start?: string;
  end?: string;
}

export interface BulkMessage {
  channel: string;
  message: any;
  options?: MessageOptions;
}

export interface BulkResult {
  success: boolean;
  result?: any;
  error?: string;
}

export interface PresenceData {
  occupancy: number;
  occupants?: Array<{
    userId: string;
    state?: any;
  }>;
}

export interface MessageData {
  channel: string;
  message: any;
  publisher?: {
    userId: string;
  };
  timestamp: string;
}

/** Which way a peer link's data is travelling right now. */
export type PeerPath = 'channel' | 'direct' | 'relay' | 'closed';

export interface PeerIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface PeerOptions {
  /** ICE servers to use. When omitted the worker is asked for them. */
  iceServers?: PeerIceServer[];
  /** Connect only through a relay, so neither player sees the other's network address. */
  relayOnly?: boolean;
  /** WebRTC implementation outside the browser. Defaults to the global RTCPeerConnection. */
  RTCPeerConnection?: any;
}

export interface PeerMessageInfo {
  reliable: boolean;
  path: PeerPath;
  from: string;
}

export interface PeerStats {
  path: PeerPath;
  roundTripMs: number | null;
  localCandidateType: string | null;
  remoteCandidateType: string | null;
}

/**
 * A direct link to one other player in one channel. Unreliable lane for
 * positions, reliable lane for events. Text frames carry JSON, binary frames
 * carry bytes (delivered as Uint8Array).
 */
export declare class Peer extends EventEmitter {
  readonly userId: string;
  readonly path: PeerPath;
  /** Round trip on the link in ms, updated about once a second; null until measured. */
  readonly roundTripMs: number | null;

  /** Send on the unreliable lane. Returns the path it went on. */
  sendUnreliable(data: any): PeerPath;
  /** Send on the reliable lane. Returns the path it went on. */
  sendReliable(data: any): PeerPath;
  getStats(): Promise<PeerStats>;
  /** Close the link. The other player's link closes too. */
  close(): void;

  on(event: 'message', listener: (data: any, info: PeerMessageInfo) => void): this;
  on(event: 'path', listener: (path: PeerPath) => void): this;
  on(event: 'restart', listener: (data: { reason: string; attempt: number }) => void): this;
  on(event: 'close', listener: (data: { reason: string }) => void): this;
  on(event: 'error', listener: (error: Error & { code?: string }) => void): this;
  on(event: string, listener: (...args: any[]) => void): this;
}

export declare class Channel extends EventEmitter {
  constructor(name: string, client: OddSockets);

  readonly name: string;

  /**
   * Open a direct link to another player in this channel. Both players must be
   * subscribed. A link the other player opens arrives as the 'peer' event.
   */
  peer(userId: string, options?: PeerOptions): Peer;
  on(event: 'peer', listener: (peer: Peer) => void): this;
  on(event: string, listener: (...args: any[]) => void): this;

  subscribe(callback: (message: MessageData) => void, options?: SubscriptionOptions): Promise<void>;
  unsubscribe(): Promise<void>;
  publish(message: any, options?: MessageOptions): Promise<any>;
  getHistory(options?: HistoryOptions): Promise<MessageData[]>;
  getPresence(): Promise<PresenceData>;
  updateState(state: any): Promise<void>;
  
  isSubscribed(): boolean;
  getName(): string;
  getPresenceMap(): Map<string, any>;
  getCachedHistory(): MessageData[];
}

export declare class OddSockets extends EventEmitter {
  constructor(config: OddSocketsConfig);
  
  connect(): Promise<void>;
  disconnect(): void;
  
  channel(channelName: string): Channel;
  
  getState(): 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  getWorkerInfo(): WorkerInfo | null;
  getClientIdentifier(): string;
  getSessionInfo(): SessionInfo | null;
  
  publishBulk(messages: BulkMessage[]): Promise<BulkResult[]>;

  getUsageStats(): Promise<UsageStats>;
  
  // Events
  on(event: 'connecting', listener: () => void): this;
  on(event: 'connected', listener: () => void): this;
  on(event: 'disconnected', listener: (reason?: string) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'reconnecting', listener: (data: { attempt: number; maxAttempts: number; delay: number }) => void): this;
  /** Fired after a successful reconnect, once every previously subscribed channel has been re-subscribed. */
  on(event: 'reconnected', listener: () => void): this;
  on(event: 'max_reconnect_attempts_reached', listener: () => void): this;
  on(event: 'worker_assigned', listener: (data: { workerId: string; workerUrl: string; session?: SessionInfo; clientIdentifier: string }) => void): this;
  on(event: 'token_refreshed', listener: (data: { expiresAt: number | null }) => void): this;
  on(event: string, listener: (...args: any[]) => void): this;
}

export declare function create(config: OddSocketsConfig): OddSockets;

export declare const version: string;

export default OddSockets;
