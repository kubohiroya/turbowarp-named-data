import {
  NAMED_DATA_ERROR_CODES,
  NAMED_DATA_KINDS,
  NAMED_DATA_NATIVE_REPRESENTATIONS,
  NAMED_DATA_REGISTRY_SYMBOL,
  NAMED_DATA_REGISTRY_SYMBOL_KEY,
  NAMED_DATA_REPRESENTATIONS,
  NAMED_DATA_SCOPES,
  NAMED_DATA_SCHEMA_ID_PATTERN,
  NAMED_DATA_SCHEMA_VERSION_PATTERN,
  NamedDataError,
  isNamedDataNamespace,
  type NamedDataBody,
  type NamedDataErrorCode,
  type NamedDataMetadata,
  type NamedDataObservationCandidate,
  type NamedDataProvider,
  type NamedDataProviderRegistration,
  type NamedDataReference,
  type NamedDataRegistryService,
  type NamedDataReleaseReason,
  type NamedDataRepresentation,
  type NamedDataResolveContext,
  type NamedDataScope,
  type NamedDataSchemaRef
} from './contract.js';

type RuntimeHost = object & {[NAMED_DATA_REGISTRY_SYMBOL]?: unknown};

interface ProviderEntry {
  readonly provider: NamedDataProvider;
  readonly lifetime: 'session' | 'persistent';
}

interface OpenHandle {
  readonly namespace: string;
  readonly kind: NamedDataReference['kind'];
  readonly release: (reason?: NamedDataReleaseReason) => void | Promise<void>;
}

interface LifecycleBinding {
  readonly registry: NamedDataRegistryService;
  readonly listener: () => void;
  references: number;
}

const LIFECYCLE_SYMBOL = Symbol.for('@kubohiroya/turbowarp-named-data/lifecycle');
const errorCodes = new Set<string>(NAMED_DATA_ERROR_CODES);

export class NamedDataRegistry implements NamedDataRegistryService {
  private readonly providers = new Map<string, ProviderEntry>();
  /** Only release callbacks are retained here; body payloads are never retained. */
  private readonly handles = new Set<OpenHandle>();

  private candidates = new WeakMap<NamedDataObservationCandidate, {owner: object; entry: ProviderEntry}>();

  public listObservationCandidates(
    scope: NamedDataScope, context: NamedDataResolveContext
  ): readonly NamedDataObservationCandidate[] {
    throwIfAborted(context.signal);
    const owner = scope === 'target' ? context.target : context.project;
    if (!owner || !NAMED_DATA_SCOPES.includes(scope)) {
      throw new NamedDataError('NAMED_DATA_SCOPE_MISMATCH', 'Observation requires a matching scope.');
    }
    const result: NamedDataObservationCandidate[] = [];
    for (const entry of this.providers.values()) {
      const {provider} = entry;
      if (!provider.listObservationCandidates) continue;
      const names = new Set<string>();
      for (const item of provider.listObservationCandidates(scope, context)) {
        const {reference, revision, observable} = item;
        const {namespace, kind, name, scope: declared} = reference;
        if (namespace !== provider.namespace || kind !== provider.kind || declared !== scope ||
          !revision || typeof revision !== 'string' || typeof observable !== 'boolean' || names.has(name)) {
          throw invalidMetadata();
        }
        const schemaRef = snapshotSchemaRef(reference.schemaRef);
        const ref = Object.freeze({namespace, kind, name, scope, ...(schemaRef && {schemaRef})});
        validateReferenceShape(ref, 'raw');
        names.add(name);
        const candidate = Object.freeze({reference: ref, revision, observable});
        this.candidates.set(candidate, {owner, entry});
        result.push(candidate);
      }
    }
    throwIfAborted(context.signal);
    return Object.freeze(result);
  }

  public isObservationCurrent(candidate: NamedDataObservationCandidate, context: NamedDataResolveContext): boolean {
    const issued = this.candidates.get(candidate);
    if (!issued || context.signal?.aborted) return false;
    const {scope, namespace, kind, name, schemaRef} = candidate.reference;
    if (issued.owner !== (scope === 'target' ? context.target : context.project) ||
      this.providers.get(providerKey(namespace, kind)) !== issued.entry) return false;
    return issued.entry.provider.listObservationCandidates?.(scope, context).some(item =>
      item.reference.scope === scope && item.reference.namespace === namespace && item.reference.kind === kind &&
      item.reference.name === name && item.revision === candidate.revision && item.observable === candidate.observable &&
      sameSchemaRef(schemaRef, item.reference.schemaRef)) ?? false;
  }

  public registerProvider(
    provider: NamedDataProvider,
    options: {readonly lifetime?: 'session' | 'persistent'} = {}
  ): NamedDataProviderRegistration {
    requireNamespace(provider.namespace);
    if (!NAMED_DATA_KINDS.includes(provider.kind)) {
      throw new NamedDataError('NAMED_DATA_INVALID_REF', `Unknown provider kind: ${provider.kind}`);
    }
    const key = providerKey(provider.namespace, provider.kind);
    if (this.providers.has(key)) {
      throw new NamedDataError(
        'NAMED_DATA_PROVIDER_CONFLICT',
        `Provider is already registered: ${provider.namespace}/${provider.kind}`
      );
    }
    const entry = {provider, lifetime: options.lifetime ?? 'session'} as const;
    this.providers.set(key, entry);
    let active = true;
    return {
      namespace: provider.namespace,
      kind: provider.kind,
      unregister: async () => {
        if (!active) return;
        active = false;
        if (this.providers.get(key) === entry) {
          this.providers.delete(key);
          await this.releaseHandlesForProvider(provider.namespace, provider.kind);
          await provider.release('shutdown');
        }
      }
    };
  }

  public canResolve(
    reference: NamedDataReference,
    representation: NamedDataRepresentation
  ): boolean {
    try {
      validateReferenceShape(reference, representation);
      const provider = this.providers.get(providerKey(reference.namespace, reference.kind))?.provider;
      return provider?.canResolve(reference, representation) ?? false;
    } catch {
      return false;
    }
  }

  public async stat(
    reference: NamedDataReference,
    representation: NamedDataRepresentation,
    context: NamedDataResolveContext = {}
  ): Promise<NamedDataMetadata> {
    const provider = this.resolveProvider(reference, representation, context);
    throwIfAborted(context.signal);
    try {
      const metadata = snapshotMetadata(await provider.stat(reference, representation, context));
      throwIfAborted(context.signal);
      validateMetadata(metadata, reference, representation);
      return metadata;
    } catch (error) {
      throw normalizeProviderError(error);
    }
  }

  public async openBody(
    reference: NamedDataReference,
    representation: NamedDataRepresentation,
    context: NamedDataResolveContext = {}
  ): Promise<NamedDataBody> {
    const provider = this.resolveProvider(reference, representation, context);
    throwIfAborted(context.signal);
    let opened: NamedDataBody;
    let metadata: NamedDataMetadata;
    try {
      opened = await provider.openBody(reference, representation, context);
      metadata = snapshotMetadata(opened);
      validateMetadata(metadata, reference, representation);
      if (!(opened.body instanceof Uint8Array) && !(opened.body instanceof ReadableStream)) {
        throw new NamedDataError('NAMED_DATA_INVALID_METADATA', 'Provider returned an invalid body.');
      }
    } catch (error) {
      throw normalizeProviderError(error);
    }

    if (context.signal?.aborted) {
      await opened.release('abort');
      throw abortedError();
    }

    let released = false;
    let abortListener: (() => void) | undefined;
    const tracked: OpenHandle = {
      namespace: reference.namespace,
      kind: reference.kind,
      release: async (reason = 'complete') => {
        if (released) return;
        released = true;
        if (abortListener && context.signal) {
          context.signal.removeEventListener('abort', abortListener);
        }
        this.handles.delete(tracked);
        await opened.release(reason);
      }
    };
    this.handles.add(tracked);
    if (context.signal) {
      abortListener = () => {
        void Promise.resolve(tracked.release('abort')).catch(() => undefined);
      };
      context.signal.addEventListener('abort', abortListener, {once: true});
      if (context.signal.aborted) {
        await tracked.release('abort');
        throw abortedError();
      }
    }
    return Object.freeze({
      ...metadata,
      body: opened.body,
      release: tracked.release
    });
  }

  public async clearSession(): Promise<void> {
    this.candidates = new WeakMap();
    const handles = [...this.handles];
    this.handles.clear();
    await Promise.allSettled(handles.map((handle) => handle.release('shutdown')));

    const sessionEntries = [...this.providers.entries()].filter(
      ([, entry]) => entry.lifetime === 'session'
    );
    for (const [namespace] of sessionEntries) this.providers.delete(namespace);
    await Promise.allSettled(
      sessionEntries.map(([, entry]) => entry.provider.release('shutdown'))
    );
    await Promise.allSettled(
      [...this.providers.values()].map((entry) => entry.provider.clearSession?.())
    );
  }

  private resolveProvider(
    reference: NamedDataReference,
    representation: NamedDataRepresentation,
    context: NamedDataResolveContext
  ): NamedDataProvider {
    validateReference(reference, representation, context);
    const provider = this.providers.get(providerKey(reference.namespace, reference.kind))?.provider;
    if (!provider) {
      const hasNamespace = [...this.providers.values()].some(
        (entry) => entry.provider.namespace === reference.namespace
      );
      throw new NamedDataError(
        hasNamespace ? 'NAMED_DATA_KIND_MISMATCH' : 'NAMED_DATA_PROVIDER_NOT_FOUND',
        hasNamespace
          ? `No provider for kind ${reference.kind} is registered in namespace ${reference.namespace}.`
          : `No provider can resolve namespace: ${reference.namespace}`
      );
    }
    if (!provider.canResolve(reference, representation)) {
      throw new NamedDataError(
        'NAMED_DATA_REPRESENTATION_UNSUPPORTED',
        `Provider ${reference.namespace} does not support representation: ${representation}`
      );
    }
    return provider;
  }

  private async releaseHandlesForProvider(
    namespace: string,
    kind: NamedDataReference['kind']
  ): Promise<void> {
    const handles = [...this.handles].filter(
      (handle) => handle.namespace === namespace && handle.kind === kind
    );
    await Promise.allSettled(handles.map((handle) => handle.release('shutdown')));
  }
}

export function installNamedDataRegistry(runtime: object): NamedDataRegistryService {
  const host = runtime as RuntimeHost;
  const existing = host[NAMED_DATA_REGISTRY_SYMBOL];
  if (existing !== undefined) return requireCompatibleRegistry(existing);
  const registry = new NamedDataRegistry();
  Object.defineProperty(host, NAMED_DATA_REGISTRY_SYMBOL, {
    configurable: true,
    enumerable: false,
    writable: false,
    value: registry
  });
  return registry;
}

export function getNamedDataRegistry(runtime: object): NamedDataRegistryService | undefined {
  const existing = (runtime as RuntimeHost)[NAMED_DATA_REGISTRY_SYMBOL];
  return existing === undefined ? undefined : requireCompatibleRegistry(existing);
}

export function bindNamedDataRegistryLifecycle(
  runtime: {on(event: string, listener: () => void): void; off?(event: string, listener: () => void): void},
  registry: NamedDataRegistryService
): () => void {
  const host = runtime as typeof runtime & {[LIFECYCLE_SYMBOL]?: unknown};
  const existing = host[LIFECYCLE_SYMBOL];
  if (existing !== undefined) {
    if (!isLifecycleBinding(existing) || existing.registry !== registry) {
      throw new NamedDataError(
        'NAMED_DATA_INVALID_REGISTRY',
        'Runtime already has a lifecycle binding for a different registry.'
      );
    }
    existing.references += 1;
    return lifecycleUnbind(runtime, host, existing);
  }
  const listener = (): void => {
    void registry.clearSession();
  };
  runtime.on('PROJECT_STOP_ALL', listener);
  const binding: LifecycleBinding = {registry, listener, references: 1};
  Object.defineProperty(host, LIFECYCLE_SYMBOL, {
    configurable: true,
    enumerable: false,
    writable: false,
    value: binding
  });
  return lifecycleUnbind(runtime, host, binding);
}

function isLifecycleBinding(value: unknown): value is LifecycleBinding {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<LifecycleBinding>;
  return (
    isCompatibleRegistry(candidate.registry) &&
    typeof candidate.listener === 'function' &&
    Number.isSafeInteger(candidate.references) &&
    (candidate.references ?? -1) >= 0
  );
}

function lifecycleUnbind(
  runtime: {off?(event: string, listener: () => void): void},
  host: {[LIFECYCLE_SYMBOL]?: unknown},
  binding: LifecycleBinding
): () => void {
  let active = true;
  return () => {
    if (!active || host[LIFECYCLE_SYMBOL] !== binding) return;
    active = false;
    binding.references -= 1;
    if (binding.references > 0) return;
    if (runtime.off) {
      runtime.off('PROJECT_STOP_ALL', binding.listener);
      delete host[LIFECYCLE_SYMBOL];
    }
  };
}

function requireCompatibleRegistry(value: unknown): NamedDataRegistryService {
  if (isCompatibleRegistry(value)) return value;
  throw new NamedDataError(
    'NAMED_DATA_INVALID_REGISTRY',
    `Runtime slot ${NAMED_DATA_REGISTRY_SYMBOL_KEY} contains an invalid registry.`
  );
}

function isCompatibleRegistry(value: unknown): value is NamedDataRegistryService {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const candidate = value as Partial<NamedDataRegistryService>;
    return (
      typeof candidate.registerProvider === 'function' &&
      typeof candidate.canResolve === 'function' &&
      typeof candidate.stat === 'function' &&
      typeof candidate.openBody === 'function' &&
      typeof candidate.clearSession === 'function'
    );
  } catch {
    return false;
  }
}

function validateReference(
  reference: NamedDataReference,
  representation: NamedDataRepresentation,
  context: NamedDataResolveContext
): void {
  validateReferenceShape(reference, representation);
  if (reference.scope === 'target' && context.target === undefined) {
    throw new NamedDataError('NAMED_DATA_SCOPE_MISMATCH', 'Target scope requires target context.');
  }
  if (reference.scope === 'project' && context.project === undefined) {
    throw new NamedDataError('NAMED_DATA_SCOPE_MISMATCH', 'Project scope requires project context.');
  }
  throwIfAborted(context.signal);
}

function validateReferenceShape(
  reference: NamedDataReference,
  representation: NamedDataRepresentation
): void {
  if (!reference || typeof reference !== 'object') throw invalidReference();
  requireNamespace(reference.namespace);
  if (
    typeof reference.name !== 'string' ||
    reference.name.length === 0 ||
    reference.name.length > 256 ||
    containsControlCharacter(reference.name) ||
    !NAMED_DATA_KINDS.includes(reference.kind) ||
    !NAMED_DATA_SCOPES.includes(reference.scope) ||
    !NAMED_DATA_REPRESENTATIONS.includes(representation)
  ) {
    throw invalidReference();
  }
  if (reference.schemaRef !== undefined) validateSchemaRef(reference.kind, reference.schemaRef);
}

function validateMetadata(
  metadata: NamedDataMetadata,
  reference: NamedDataReference,
  representation: NamedDataRepresentation
): void {
  if (
    metadata.representation !== representation ||
    !isNativeRepresentation(metadata.reference.kind, metadata.nativeRepresentation) ||
    metadata.reference.namespace !== reference.namespace ||
    metadata.reference.name !== reference.name ||
    metadata.reference.kind !== reference.kind ||
    metadata.reference.scope !== reference.scope ||
    typeof metadata.mediaType !== 'string' ||
    metadata.mediaType.length === 0 ||
    typeof metadata.revision !== 'string' ||
    metadata.revision.length === 0 ||
    typeof metadata.replayable !== 'boolean' ||
    (metadata.byteLength !== undefined &&
      (!Number.isSafeInteger(metadata.byteLength) || metadata.byteLength < 0)) ||
    (metadata.digest !== undefined && !/^sha256-[A-Za-z0-9_-]+$/u.test(metadata.digest))
  ) {
    throw invalidMetadata();
  }
  const expectedSchema = reference.schemaRef;
  const actualSchema = metadata.schemaRef;
  if (actualSchema !== undefined) {
    validateSchemaRef(metadata.reference.kind, actualSchema, 'NAMED_DATA_INVALID_METADATA');
  }
  if (metadata.reference.schemaRef !== undefined) {
    validateSchemaRef(metadata.reference.kind, metadata.reference.schemaRef, 'NAMED_DATA_INVALID_METADATA');
  }
  if (
    !sameSchemaRef(expectedSchema, actualSchema) ||
    !sameSchemaRef(expectedSchema, metadata.reference.schemaRef)
  ) {
    throw new NamedDataError(
      'NAMED_DATA_SCHEMA_VERSION_MISMATCH',
      'Provider schemaRef does not match the requested reference.'
    );
  }
}

/**
 * Copies provider metadata once so validation and consumers observe the same frozen identity.
 * Fields are read exactly once; payload bodies are never part of the snapshot.
 */
function snapshotMetadata(metadata: NamedDataMetadata): NamedDataMetadata {
  if (typeof metadata !== 'object' || metadata === null) throw invalidMetadata();
  const source = metadata.reference as unknown;
  if (typeof source !== 'object' || source === null) throw invalidMetadata();
  const {namespace, name, kind, scope, schemaRef: referenceSchemaRef} = source as NamedDataReference;
  const {nativeRepresentation, representation, mediaType, byteLength, digest, revision, replayable, schemaRef} =
    metadata;
  const reference = snapshotSchemaRef(referenceSchemaRef);
  const resolved = snapshotSchemaRef(schemaRef);
  return Object.freeze({
    reference: Object.freeze({
      namespace, name, kind, scope,
      ...(reference === undefined ? {} : {schemaRef: reference})
    }),
    nativeRepresentation,
    representation,
    mediaType,
    ...(byteLength === undefined ? {} : {byteLength}),
    ...(digest === undefined ? {} : {digest}),
    revision,
    replayable,
    ...(resolved === undefined ? {} : {schemaRef: resolved})
  });
}

function snapshotSchemaRef(schemaRef: unknown): NamedDataSchemaRef | undefined {
  if (schemaRef === undefined) return undefined;
  if (typeof schemaRef !== 'object' || schemaRef === null || Object.keys(schemaRef).some(
    (key) => key !== 'id' && key !== 'version'
  )) {
    throw invalidSchemaRef('NAMED_DATA_INVALID_METADATA');
  }
  const {id, version} = schemaRef as {id?: unknown; version?: unknown};
  if (typeof id !== 'string' || typeof version !== 'string') {
    throw invalidSchemaRef('NAMED_DATA_INVALID_METADATA');
  }
  return Object.freeze({id, version});
}

function validateSchemaRef(
  kind: NamedDataReference['kind'],
  schemaRef: unknown,
  errorCode: 'NAMED_DATA_INVALID_REF' | 'NAMED_DATA_INVALID_METADATA' = 'NAMED_DATA_INVALID_REF'
): asserts schemaRef is {readonly id: string; readonly version: string} {
  if (
    kind !== 'structured' ||
    typeof schemaRef !== 'object' || schemaRef === null ||
    !NAMED_DATA_SCHEMA_ID_PATTERN.test(String((schemaRef as {id?: unknown}).id ?? '')) ||
    !NAMED_DATA_SCHEMA_VERSION_PATTERN.test(String((schemaRef as {version?: unknown}).version ?? '')) ||
    Object.keys(schemaRef).some((key) => key !== 'id' && key !== 'version')
  ) {
    throw invalidSchemaRef(errorCode);
  }
}

function invalidSchemaRef(
  errorCode: 'NAMED_DATA_INVALID_REF' | 'NAMED_DATA_INVALID_METADATA'
): NamedDataError {
  return new NamedDataError(
    errorCode,
    'Invalid schemaRef; schema references require a structured value, stable id, and full SemVer version.'
  );
}

function invalidMetadata(): NamedDataError {
  return new NamedDataError('NAMED_DATA_INVALID_METADATA', 'Provider returned invalid metadata.');
}

function sameSchemaRef(
  left: NamedDataReference['schemaRef'],
  right: NamedDataMetadata['schemaRef']
): boolean {
  return left === undefined
    ? right === undefined
    : right !== undefined && left.id === right.id && left.version === right.version;
}

function isNativeRepresentation(
  kind: NamedDataReference['kind'],
  representation: NamedDataRepresentation
): boolean {
  return NAMED_DATA_NATIVE_REPRESENTATIONS[kind].includes(representation);
}

function requireNamespace(namespace: string): void {
  if (!isNamedDataNamespace(namespace)) {
    throw invalidReference('Invalid namespace.');
  }
}

function providerKey(namespace: string, kind: NamedDataReference['kind']): string {
  return `${namespace}\0${kind}`;
}

function containsControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 31 || code === 127;
  });
}

function invalidReference(message = 'Invalid named-data reference.'): NamedDataError {
  return new NamedDataError('NAMED_DATA_INVALID_REF', message);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortedError();
}

function abortedError(): NamedDataError {
  return new NamedDataError('NAMED_DATA_ABORTED', 'Named-data operation was aborted.');
}

function normalizeProviderError(error: unknown): NamedDataError {
  if (error instanceof NamedDataError) return error;
  if (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    errorCodes.has(error.code)
  ) {
    return new NamedDataError(error.code as NamedDataErrorCode, error.message, {cause: error});
  }
  return new NamedDataError('NAMED_DATA_PROVIDER_RELEASED', 'Provider operation failed.', {
    cause: error
  });
}
