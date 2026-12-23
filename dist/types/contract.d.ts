export declare const NAMED_DATA_REGISTRY_SYMBOL_KEY: "@kubohiroya/turbowarp-named-data/registry";
export declare const NAMED_DATA_REGISTRY_SYMBOL: unique symbol;
export declare const NAMED_DATA_NAMESPACE_PATTERN: RegExp;
export declare function isNamedDataNamespace(value: unknown): value is string;
export declare const NAMED_DATA_KINDS: readonly ["structured", "document", "binary", "asset"];
export declare const NAMED_DATA_SCOPES: readonly ["target", "project"];
export declare const NAMED_DATA_REPRESENTATIONS: readonly ["json", "yaml", "html", "markdown", "raw"];
export declare const NAMED_DATA_SCHEMA_ID_PATTERN: RegExp;
export declare const NAMED_DATA_SCHEMA_VERSION_PATTERN: RegExp;
export declare const NAMED_DATA_ERROR_CODES: readonly ["NAMED_DATA_INVALID_REF", "NAMED_DATA_INVALID_REGISTRY", "NAMED_DATA_PROVIDER_CONFLICT", "NAMED_DATA_PROVIDER_NOT_FOUND", "NAMED_DATA_NOT_FOUND", "NAMED_DATA_KIND_MISMATCH", "NAMED_DATA_SCOPE_MISMATCH", "NAMED_DATA_SCHEMA_NOT_FOUND", "NAMED_DATA_SCHEMA_VERSION_MISMATCH", "NAMED_DATA_SCHEMA_UNRESOLVED", "NAMED_DATA_REPRESENTATION_UNSUPPORTED", "NAMED_DATA_INVALID_METADATA", "NAMED_DATA_BODY_TOO_LARGE", "NAMED_DATA_ABORTED", "NAMED_DATA_PROVIDER_RELEASED"];
export type NamedDataKind = (typeof NAMED_DATA_KINDS)[number];
export type NamedDataScope = (typeof NAMED_DATA_SCOPES)[number];
export type NamedDataRepresentation = (typeof NAMED_DATA_REPRESENTATIONS)[number];
/** Native byte forms retained by each provider kind; this does not enable conversion. */
export declare const NAMED_DATA_NATIVE_REPRESENTATIONS: Readonly<Record<NamedDataKind, readonly NamedDataRepresentation[]>>;
export type NamedDataErrorCode = (typeof NAMED_DATA_ERROR_CODES)[number];
export type NamedDataReleaseReason = 'complete' | 'cancel' | 'abort' | 'error' | 'shutdown';
/** Stable schema identity only. Schema documents and value payloads stay outside this registry. */
export interface NamedDataSchemaRef {
    readonly id: string;
    /** Complete Semantic Version, including any prerelease or build metadata. */
    readonly version: string;
}
export interface NamedDataReference {
    readonly namespace: string;
    readonly name: string;
    readonly kind: NamedDataKind;
    readonly scope: NamedDataScope;
    readonly schemaRef?: NamedDataSchemaRef;
}
export interface NamedDataResolveContext {
    /** Runtime-local identity. Required only for target-scoped references. */
    readonly target?: object;
    /** Runtime-local project identity. Required only for project-scoped references. */
    readonly project?: object;
    readonly signal?: AbortSignal;
}
export interface NamedDataMetadata {
    readonly reference: NamedDataReference;
    /** Must match reference.schemaRef exactly when the reference declares one. */
    readonly schemaRef?: NamedDataSchemaRef;
    /** Native byte form for the reference kind. Documents allow HTML, Markdown, YAML or JSON; no automatic conversion is implied. */
    readonly nativeRepresentation: NamedDataRepresentation;
    /** Representation selected for this resolved body. */
    readonly representation: NamedDataRepresentation;
    readonly mediaType: string;
    readonly byteLength?: number;
    readonly digest?: `sha256-${string}`;
    /** Opaque provider revision. Consumers must not parse or order this value. */
    readonly revision: string;
    readonly replayable: boolean;
}
export interface NamedDataBody extends NamedDataMetadata {
    readonly body: Uint8Array | ReadableStream<Uint8Array>;
    release(reason?: NamedDataReleaseReason): void | Promise<void>;
}
export interface NamedDataObservationCandidate {
    readonly reference: NamedDataReference;
    /** Equality token for this binding, not a clock or an operation count. */
    readonly revision: string;
    readonly observable: boolean;
}
export interface NamedDataProvider {
    /** Synchronous metadata only. Never open bodies, run reporters or subscribe here. */
    listObservationCandidates?(scope: NamedDataScope, context: NamedDataResolveContext): readonly NamedDataObservationCandidate[];
    readonly namespace: string;
    readonly kind: NamedDataKind;
    canResolve(reference: NamedDataReference, representation: NamedDataRepresentation): boolean;
    stat(reference: NamedDataReference, representation: NamedDataRepresentation, context: NamedDataResolveContext): NamedDataMetadata | Promise<NamedDataMetadata>;
    openBody(reference: NamedDataReference, representation: NamedDataRepresentation, context: NamedDataResolveContext): NamedDataBody | Promise<NamedDataBody>;
    /** Release all provider-owned resources. Must be idempotent. */
    release(reason?: NamedDataReleaseReason): void | Promise<void>;
    /** Drop project-session state while retaining a persistent registration. */
    clearSession?(): void | Promise<void>;
}
export interface NamedDataProviderRegistration {
    readonly namespace: string;
    readonly kind: NamedDataKind;
    unregister(): Promise<void>;
}
export interface NamedDataRegistryService {
    listObservationCandidates?(scope: NamedDataScope, context: NamedDataResolveContext): readonly NamedDataObservationCandidate[];
    isObservationCurrent?(candidate: NamedDataObservationCandidate, context: NamedDataResolveContext): boolean;
    registerProvider(provider: NamedDataProvider, options?: {
        readonly lifetime?: 'session' | 'persistent';
    }): NamedDataProviderRegistration;
    canResolve(reference: NamedDataReference, representation: NamedDataRepresentation): boolean;
    stat(reference: NamedDataReference, representation: NamedDataRepresentation, context?: NamedDataResolveContext): Promise<NamedDataMetadata>;
    openBody(reference: NamedDataReference, representation: NamedDataRepresentation, context?: NamedDataResolveContext): Promise<NamedDataBody>;
    clearSession(): Promise<void>;
}
export declare class NamedDataError extends Error {
    readonly code: NamedDataErrorCode;
    constructor(code: NamedDataErrorCode, message: string, options?: ErrorOptions);
}
