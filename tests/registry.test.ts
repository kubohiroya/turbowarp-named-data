import {describe, expect, it, vi} from 'vitest';
import {
  NAMED_DATA_REGISTRY_SYMBOL,
  NamedDataError,
  type NamedDataBody,
  type NamedDataMetadata,
  type NamedDataProvider,
  type NamedDataReference,
  type NamedDataRepresentation
} from '../src/contract.js';
import {
  bindNamedDataRegistryLifecycle,
  getNamedDataRegistry,
  installNamedDataRegistry,
  NamedDataRegistry
} from '../src/registry.js';

const targetReference: NamedDataReference = {
  namespace: 'structured', name: 'profile', kind: 'structured', scope: 'target'
};

function provider(
  namespace = 'structured',
  kind: NamedDataProvider['kind'] = 'structured'
): NamedDataProvider & {
  releaseMock: ReturnType<typeof vi.fn>;
  bodyRelease: ReturnType<typeof vi.fn>;
  clearSessionMock: ReturnType<typeof vi.fn>;
} {
  const bodyRelease = vi.fn();
  const releaseMock = vi.fn();
  const clearSessionMock = vi.fn();
  const metadata = (reference: NamedDataReference, representation: NamedDataRepresentation): NamedDataMetadata => ({
    reference: {...reference}, nativeRepresentation: representation, representation, mediaType: 'application/json; charset=utf-8',
    byteLength: 2, revision: 'opaque:r7', replayable: true
  });
  return {
    namespace, kind, canResolve: () => true,
    stat: (reference, representation) => metadata(reference, representation),
    openBody: (reference, representation): NamedDataBody => ({
      ...metadata(reference, representation), body: new Uint8Array([123, 125]), release: bodyRelease
    }),
    release: releaseMock, clearSession: clearSessionMock,
    releaseMock, bodyRelease, clearSessionMock
  };
}

describe('NamedDataRegistry', () => {
  it('shares one registry between independent callers', () => {
    const runtime = {};
    const first = installNamedDataRegistry(runtime);
    expect(installNamedDataRegistry(runtime)).toBe(first);
    expect(getNamedDataRegistry(runtime)).toBe(first);
    expect(Object.getOwnPropertySymbols(runtime)).toContain(NAMED_DATA_REGISTRY_SYMBOL);
  });

  it('rejects an invalid value in the shared runtime slot', () => {
    const runtime = {[NAMED_DATA_REGISTRY_SYMBOL]: {}};
    expect(() => installNamedDataRegistry(runtime)).toThrowError(
      expect.objectContaining({code: 'NAMED_DATA_INVALID_REGISTRY'})
    );
  });

  it('rejects a registry-shaped value with missing service methods', () => {
    const runtime = {
      [NAMED_DATA_REGISTRY_SYMBOL]: {
        registerProvider: () => undefined
      }
    };
    expect(() => getNamedDataRegistry(runtime)).toThrowError(
      expect.objectContaining({code: 'NAMED_DATA_INVALID_REGISTRY'})
    );
  });

  it('rejects a duplicate namespace-kind provider and releases on unregister', async () => {
    const registry = new NamedDataRegistry();
    const first = provider();
    const registration = registry.registerProvider(first);
    expect(() => registry.registerProvider(provider())).toThrowError(
      expect.objectContaining({code: 'NAMED_DATA_PROVIDER_CONFLICT'})
    );
    await registration.unregister();
    await registration.unregister();
    expect(first.releaseMock).toHaveBeenCalledTimes(1);
  });

  it('dispatches different kinds registered in the same namespace', async () => {
    const registry = new NamedDataRegistry();
    const structured = provider('shared', 'structured');
    const asset = provider('shared', 'asset');
    registry.registerProvider(structured);
    registry.registerProvider(asset);

    const structuredReference = {...targetReference, namespace: 'shared'};
    const assetReference = {...targetReference, namespace: 'shared', kind: 'asset' as const};
    await expect(
      registry.stat(structuredReference, 'json', {target: {}})
    ).resolves.toMatchObject({reference: structuredReference});
    await expect(
      registry.stat(assetReference, 'raw', {target: {}})
    ).resolves.toMatchObject({reference: assetReference});
  });

  it('unregisters and releases handles for only one namespace-kind pair', async () => {
    const registry = new NamedDataRegistry();
    const structured = provider('shared', 'structured');
    const asset = provider('shared', 'asset');
    const structuredRegistration = registry.registerProvider(structured);
    registry.registerProvider(asset);
    await registry.openBody(
      {...targetReference, namespace: 'shared'},
      'json',
      {target: {}}
    );
    await registry.openBody(
      {...targetReference, namespace: 'shared', kind: 'asset'},
      'raw',
      {target: {}}
    );

    await structuredRegistration.unregister();

    expect(structured.bodyRelease).toHaveBeenCalledWith('shutdown');
    expect(asset.bodyRelease).not.toHaveBeenCalled();
    expect(registry.canResolve({...targetReference, namespace: 'shared'}, 'json')).toBe(false);
    expect(registry.canResolve({...targetReference, namespace: 'shared', kind: 'asset'}, 'raw')).toBe(true);
  });

  it('releases namespace handles before unregistering their provider', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    const registration = registry.registerProvider(source);
    await registry.openBody(targetReference, 'json', {target: {}});
    await registration.unregister();
    expect(source.bodyRelease).toHaveBeenCalledWith('shutdown');
    expect(source.releaseMock).toHaveBeenCalledTimes(1);
  });

  it('keeps target and project resolution contexts distinct', async () => {
    const registry = new NamedDataRegistry();
    registry.registerProvider(provider());
    await expect(registry.stat(targetReference, 'json', {project: {}})).rejects.toMatchObject({code: 'NAMED_DATA_SCOPE_MISMATCH'});
    const projectReference = {...targetReference, scope: 'project' as const};
    await expect(registry.stat(projectReference, 'json', {target: {}})).rejects.toMatchObject({code: 'NAMED_DATA_SCOPE_MISMATCH'});
    await expect(registry.stat(targetReference, 'json', {target: {}})).resolves.toMatchObject({revision: 'opaque:r7'});
  });

  it('propagates structured schema identity and rejects provider version drift', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    const schemaRef = {id: 'com.example.profile', version: '1.2.3'};
    source.stat = (reference, representation) => ({
      reference: {...reference}, schemaRef,
      nativeRepresentation: representation, representation,
      mediaType: 'application/json', revision: 'opaque:r1', replayable: true
    });
    registry.registerProvider(source);
    const reference: NamedDataReference = {...targetReference, schemaRef};
    await expect(registry.stat(reference, 'json', {target: {}})).resolves.toMatchObject({schemaRef});

    source.stat = (resolvedReference, representation) => ({
      reference: {...resolvedReference}, schemaRef: {...schemaRef, version: '1.2.2'},
      nativeRepresentation: representation, representation,
      mediaType: 'application/json', revision: 'opaque:r2', replayable: true
    });
    await expect(registry.stat(reference, 'json', {target: {}})).rejects.toMatchObject({
      code: 'NAMED_DATA_SCHEMA_VERSION_MISMATCH'
    });
  });

  it('preserves structured schema identity when opening a body', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    const schemaRef = {id: 'com.example.profile', version: '1.2.3'};
    source.openBody = async (reference, representation) => ({
      reference: {...reference}, schemaRef,
      nativeRepresentation: representation, representation,
      mediaType: 'application/json', revision: 'opaque:r1', replayable: true,
      body: new TextEncoder().encode('{"name":"Ada"}'),
      release: vi.fn(async () => undefined)
    });
    registry.registerProvider(source);
    const opened = await registry.openBody(
      {...targetReference, schemaRef}, 'json', {target: {}}
    );
    expect(opened.schemaRef).toEqual(schemaRef);
    await opened.release();
  });

  it('validates schema identity format and limits it to structured references', async () => {
    const registry = new NamedDataRegistry();
    registry.registerProvider(provider());
    await expect(registry.stat({...targetReference, schemaRef: {id: 'bad id', version: '1.0.0'}}, 'json', {target: {}}))
      .rejects.toMatchObject({code: 'NAMED_DATA_INVALID_REF'});
    await expect(registry.stat({...targetReference, kind: 'document', schemaRef: {id: 'com.example.doc', version: '1.0.0'}}, 'json', {target: {}}))
      .rejects.toMatchObject({code: 'NAMED_DATA_INVALID_REF'});
  });

  it('rejects schema identity that the provider drops, adds, or rewrites', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    const schemaRef = {id: 'com.example.profile', version: '1.2.3'};
    const respond = (overrides: Partial<NamedDataMetadata>) => {
      source.stat = (reference, representation) => ({
        reference: {...reference}, nativeRepresentation: representation, representation,
        mediaType: 'application/json', revision: 'opaque:r1', replayable: true, ...overrides
      });
    };
    registry.registerProvider(source);
    const bound: NamedDataReference = {...targetReference, schemaRef};
    const mismatch = {code: 'NAMED_DATA_SCHEMA_VERSION_MISMATCH'};

    respond({});
    await expect(registry.stat(bound, 'json', {target: {}})).rejects.toMatchObject(mismatch);
    respond({schemaRef});
    await expect(registry.stat(targetReference, 'json', {target: {}})).rejects.toMatchObject(mismatch);
    respond({schemaRef: {...schemaRef, id: 'com.example.other'}});
    await expect(registry.stat(bound, 'json', {target: {}})).rejects.toMatchObject(mismatch);
    respond({schemaRef, reference: {...targetReference, schemaRef: {...schemaRef, version: '2.0.0'}}});
    await expect(registry.stat(bound, 'json', {target: {}})).rejects.toMatchObject(mismatch);
  });

  it('rejects malformed provider schema identity as invalid metadata', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    registry.registerProvider(source);
    const bound: NamedDataReference = {
      ...targetReference, schemaRef: {id: 'com.example.profile', version: '1.2.3'}
    };
    for (const schemaRef of [
      {id: 'com.example.profile', version: '1.2'},
      {id: 'com.example.profile', version: '1.2.3', schema: {type: 'object'}},
      {id: 'com.example.profile', version: 123},
      null
    ]) {
      source.stat = (reference, representation) => ({
        reference: {...reference}, nativeRepresentation: representation, representation,
        mediaType: 'application/json', revision: 'opaque:r1', replayable: true,
        schemaRef: schemaRef as unknown as {id: string; version: string}
      });
      await expect(registry.stat(bound, 'json', {target: {}})).rejects.toMatchObject({
        code: 'NAMED_DATA_INVALID_METADATA'
      });
    }
  });

  it('returns a frozen schema identity snapshot detached from provider state', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    const providerSchemaRef = {id: 'com.example.profile', version: '1.2.3'};
    const metadata = (reference: NamedDataReference, representation: NamedDataRepresentation) => ({
      reference: {...reference, schemaRef: providerSchemaRef}, schemaRef: providerSchemaRef,
      nativeRepresentation: representation, representation,
      mediaType: 'application/json', revision: 'opaque:r1', replayable: true
    });
    source.stat = metadata;
    source.openBody = (reference, representation) => ({
      ...metadata(reference, representation), body: new Uint8Array(), release: vi.fn()
    });
    registry.registerProvider(source);
    const bound: NamedDataReference = {
      ...targetReference, schemaRef: {id: 'com.example.profile', version: '1.2.3'}
    };

    const stat = await registry.stat(bound, 'json', {target: {}});
    const opened = await registry.openBody(bound, 'json', {target: {}});
    providerSchemaRef.version = '9.9.9';
    for (const result of [stat, opened]) {
      expect(result.schemaRef).toEqual({id: 'com.example.profile', version: '1.2.3'});
      expect(result.reference.schemaRef).toEqual({id: 'com.example.profile', version: '1.2.3'});
      expect(Object.isFrozen(result.schemaRef)).toBe(true);
      expect(Object.isFrozen(result.reference)).toBe(true);
    }
    await opened.release();
  });

  it('accepts complete SemVer identities and rejects partial versions on requests', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    source.stat = (reference, representation) => ({
      reference: {...reference}, ...(reference.schemaRef ? {schemaRef: {...reference.schemaRef}} : {}),
      nativeRepresentation: representation, representation,
      mediaType: 'application/json', revision: 'opaque:r1', replayable: true
    });
    registry.registerProvider(source);
    for (const version of ['0.0.0', '1.2.3-rc.1', '1.2.3+build.7', '1.2.3-alpha.1+sha.abc']) {
      const reference = {...targetReference, schemaRef: {id: 'com.example.profile', version}};
      await expect(registry.stat(reference, 'json', {target: {}})).resolves.toMatchObject({
        schemaRef: {version}
      });
    }
    for (const version of ['1', '1.2', 'v1.2.3', '01.2.3', '1.2.3-']) {
      const reference = {...targetReference, schemaRef: {id: 'com.example.profile', version}};
      expect(registry.canResolve(reference, 'json')).toBe(false);
      await expect(registry.stat(reference, 'json', {target: {}})).rejects.toMatchObject({
        code: 'NAMED_DATA_INVALID_REF'
      });
    }
  });

  it('keeps kind and scope checks ahead of schema identity', async () => {
    const registry = new NamedDataRegistry();
    registry.registerProvider(provider('structured', 'document'));
    const bound: NamedDataReference = {
      ...targetReference, schemaRef: {id: 'com.example.profile', version: '1.0.0'}
    };
    await expect(registry.stat(bound, 'json', {target: {}})).rejects.toMatchObject({
      code: 'NAMED_DATA_KIND_MISMATCH'
    });
    registry.registerProvider(provider());
    await expect(registry.stat(bound, 'json', {project: {}})).rejects.toMatchObject({
      code: 'NAMED_DATA_SCOPE_MISMATCH'
    });
  });

  it('passes provider schema resolution errors through with stable codes', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    registry.registerProvider(source);
    const bound: NamedDataReference = {
      ...targetReference, schemaRef: {id: 'com.example.profile', version: '1.0.0'}
    };
    for (const code of ['NAMED_DATA_SCHEMA_NOT_FOUND', 'NAMED_DATA_SCHEMA_UNRESOLVED'] as const) {
      source.stat = () => { throw new NamedDataError(code, 'schema'); };
      source.openBody = () => { throw Object.assign(new Error('schema'), {code}); };
      await expect(registry.stat(bound, 'json', {target: {}})).rejects.toMatchObject({code});
      await expect(registry.openBody(bound, 'json', {target: {}})).rejects.toMatchObject({code});
    }
  });

  it('releases schema-bound bodies on project stop like any other body', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    const schemaRef = {id: 'com.example.profile', version: '1.0.0'};
    const bodyRelease = vi.fn<NamedDataBody['release']>();
    source.openBody = (reference, representation) => ({
      reference: {...reference}, schemaRef: {...schemaRef},
      nativeRepresentation: representation, representation,
      mediaType: 'application/json', revision: 'opaque:r1', replayable: true,
      body: new Uint8Array([123, 125]), release: bodyRelease
    });
    registry.registerProvider(source);
    await registry.openBody({...targetReference, schemaRef}, 'json', {target: {}});
    await registry.clearSession();
    expect(bodyRelease).toHaveBeenCalledWith('shutdown');
    expect(source.releaseMock).toHaveBeenCalledWith('shutdown');
    await expect(registry.stat({...targetReference, schemaRef}, 'json', {target: {}})).rejects.toMatchObject({
      code: 'NAMED_DATA_PROVIDER_NOT_FOUND'
    });
  });

  it('distinguishes a missing provider from an unsupported representation', async () => {
    const registry = new NamedDataRegistry();
    await expect(
      registry.stat(targetReference, 'json', {target: {}})
    ).rejects.toMatchObject({code: 'NAMED_DATA_PROVIDER_NOT_FOUND'});

    const source = provider();
    source.canResolve = (_reference, representation) => representation === 'json';
    registry.registerProvider(source);
    await expect(
      registry.stat(targetReference, 'yaml', {target: {}})
    ).rejects.toMatchObject({code: 'NAMED_DATA_REPRESENTATION_UNSUPPORTED'});
  });

  it('releases an opened body once', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    registry.registerProvider(source, {lifetime: 'persistent'});
    const body = await registry.openBody(targetReference, 'json', {target: {}});
    expect(body.body).toEqual(new Uint8Array([123, 125]));
    await body.release('complete');
    await body.release('cancel');
    expect(source.bodyRelease).toHaveBeenCalledTimes(1);
  });

  it('reports abort with a stable code', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    registry.registerProvider(source);
    const controller = new AbortController();
    controller.abort();
    await expect(registry.openBody(targetReference, 'json', {target: {}, signal: controller.signal})).rejects.toMatchObject({code: 'NAMED_DATA_ABORTED'});
    expect(source.bodyRelease).not.toHaveBeenCalled();
  });

  it('releases an open body when its signal is aborted later', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    registry.registerProvider(source, {lifetime: 'persistent'});
    const controller = new AbortController();
    await registry.openBody(targetReference, 'json', {target: {}, signal: controller.signal});
    controller.abort();
    await vi.waitFor(() => expect(source.bodyRelease).toHaveBeenCalledWith('abort'));
  });

  it('cleans session providers, open handles, and persistent session state', async () => {
    const registry = new NamedDataRegistry();
    const session = provider('structured');
    const persistent = provider('documents');
    registry.registerProvider(session);
    registry.registerProvider(persistent, {lifetime: 'persistent'});
    await registry.openBody(targetReference, 'json', {target: {}});
    await registry.clearSession();
    expect(session.bodyRelease).toHaveBeenCalledWith('shutdown');
    expect(session.releaseMock).toHaveBeenCalledWith('shutdown');
    expect(persistent.releaseMock).not.toHaveBeenCalled();
    expect(persistent.clearSessionMock).toHaveBeenCalledOnce();
  });

  it('binds cleanup to PROJECT_STOP_ALL', async () => {
    const registry = new NamedDataRegistry();
    const clear = vi.spyOn(registry, 'clearSession').mockResolvedValue();
    let listener: (() => void) | undefined;
    const runtime = {on: (_event: string, next: () => void) => (listener = next), off: vi.fn()};
    const unbind = bindNamedDataRegistryLifecycle(runtime, registry);
    listener?.();
    await vi.waitFor(() => expect(clear).toHaveBeenCalledOnce());
    unbind();
    expect(runtime.off).toHaveBeenCalledWith('PROJECT_STOP_ALL', listener);
  });

  it('keeps a shared lifecycle binding until every consumer unbinds', () => {
    const registry = new NamedDataRegistry();
    const runtime = {on: vi.fn(), off: vi.fn()};
    const unbindFirst = bindNamedDataRegistryLifecycle(runtime, registry);
    const unbindSecond = bindNamedDataRegistryLifecycle(runtime, registry);

    expect(runtime.on).toHaveBeenCalledOnce();
    unbindFirst();
    unbindFirst();
    expect(runtime.off).not.toHaveBeenCalled();
    unbindSecond();
    expect(runtime.off).toHaveBeenCalledOnce();
  });

  it('reuses the lifecycle listener when the runtime cannot remove listeners', () => {
    const registry = new NamedDataRegistry();
    const runtime = {on: vi.fn()};
    const unbindFirst = bindNamedDataRegistryLifecycle(runtime, registry);

    unbindFirst();
    const unbindSecond = bindNamedDataRegistryLifecycle(runtime, registry);

    expect(runtime.on).toHaveBeenCalledOnce();
    unbindSecond();
  });

  it('rejects an invalid shared lifecycle binding', () => {
    const registry = new NamedDataRegistry();
    const runtime = {
      on: vi.fn(),
      [Symbol.for('@kubohiroya/turbowarp-named-data/lifecycle')]: {registry}
    };

    expect(() => bindNamedDataRegistryLifecycle(runtime, registry)).toThrowError(
      expect.objectContaining({code: 'NAMED_DATA_INVALID_REGISTRY'})
    );
    expect(runtime.on).not.toHaveBeenCalled();
  });

  it('normalizes compatible provider error codes and masks arbitrary failures', async () => {
    const registry = new NamedDataRegistry();
    const source = provider();
    source.stat = () => { throw Object.assign(new Error('missing'), {code: 'NAMED_DATA_NOT_FOUND'}); };
    registry.registerProvider(source);
    await expect(registry.stat(targetReference, 'json', {target: {}})).rejects.toMatchObject({code: 'NAMED_DATA_NOT_FOUND'});
    source.stat = () => { throw new Error('secret provider details'); };
    await expect(registry.stat(targetReference, 'json', {target: {}})).rejects.toEqual(expect.any(NamedDataError));
  });
});

it.each(['yaml','json','html','markdown'] as const)('serves native %s documents without changing source bytes or persistent lifetime',async representation=>{
 const runtime={},registry=installNamedDataRegistry(runtime);
 const reference:NamedDataReference={namespace:'source-document',name:'settings',kind:'document',scope:'project'};
 const source=representation==='yaml'?'# comment\r\nvalue: "one" # keep\r\n':representation==='json'?' { "value" : "one" }\r\n':representation==='html'?'<p>one</p>\r\n':'# one\r\n';
 const bytes=new TextEncoder().encode(source),release=vi.fn(),clearSession=vi.fn();
 const metadata={reference,nativeRepresentation:representation,representation,mediaType:'text/plain; charset=utf-8',byteLength:bytes.length,revision:'source:r1',replayable:true};
 const bodyRelease=vi.fn();const provider:NamedDataProvider={namespace:reference.namespace,kind:'document',canResolve:(_ref,requested)=>requested===representation,stat:()=>metadata,openBody:()=>({...metadata,body:bytes,release:bodyRelease}),release,clearSession};
 const registration=registry.registerProvider(provider,{lifetime:'persistent'});
 expect(await registry.stat(reference,representation,{project:runtime})).toMatchObject({nativeRepresentation:representation,revision:'source:r1'});
 const body=await registry.openBody(reference,representation,{project:runtime});expect(body.body).toEqual(bytes);expect(new TextDecoder().decode(body.body as Uint8Array)).toBe(source);
 await registry.clearSession();expect(clearSession).toHaveBeenCalledTimes(1);expect(release).not.toHaveBeenCalled();expect(bodyRelease).toHaveBeenCalledTimes(1);expect(registry.canResolve(reference,representation)).toBe(true);
 await registration.unregister();expect(release).toHaveBeenCalledTimes(1);
});
it.each([['document','raw'],['structured','html'],['binary','yaml'],['asset','json']] as const)('still rejects invalid native metadata for %s/%s',async(kind,representation)=>{
 const registry=new NamedDataRegistry();registry.registerProvider(provider('boundary',kind));
 await expect(registry.openBody({namespace:'boundary',name:'x',kind,scope:'project'},representation,{project:{}})).rejects.toMatchObject({code:'NAMED_DATA_INVALID_METADATA'});
});

it('lists only scoped metadata and invalidates stale observations without opening data', async () => {
  const registry = new NamedDataRegistry();
  const p = provider();
  const a = {}, b = {}, project = {};
  const data = new Map([[a, 'r9'], [b, 'r8'], [project, 'r7']]);
  const stat = vi.spyOn(p, 'stat');
  const open = vi.spyOn(p, 'openBody');
  let name = 'runtime';
  p.listObservationCandidates = (scope, context) => {
    const revision = data.get(context[scope] ?? {});
    return revision ? [{reference: {...targetReference, name, scope}, revision, observable: true, value: 'private'}] : [];
  };
  const registration = registry.registerProvider(p, {lifetime: 'persistent'});
  registry.registerProvider(provider('legacy'));
  const [item] = registry.listObservationCandidates('target', {target: a});
  if (!item) throw Error('missing candidate');
  expect(item).toEqual({reference: {...targetReference, name}, revision: 'r9', observable: true});
  expect(registry.isObservationCurrent(item, {target: a})).toBe(true);
  expect(registry.isObservationCurrent(item, {target: b})).toBe(false);
  expect(registry.listObservationCandidates('project', {project})[0]?.revision).toBe('r7');
  expect(() => registry.listObservationCandidates('target', {project})).toThrow(/SCOPE/);
  name = 'other';
  expect(registry.isObservationCurrent(item, {target: a})).toBe(false);
  name = 'runtime';
  data.delete(a);
  expect(registry.isObservationCurrent(item, {target: a})).toBe(false);
  data.set(a, 'r1');
  expect(registry.isObservationCurrent(item, {target: a})).toBe(false);
  const [fresh] = registry.listObservationCandidates('target', {target: a});
  if (!fresh) throw Error('missing candidate');
  await registry.clearSession();
  expect(registry.isObservationCurrent(fresh, {target: a})).toBe(false);
  await registration.unregister();
  expect(registry.listObservationCandidates('target', {target: a})).toEqual([]);
  expect(stat).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});
