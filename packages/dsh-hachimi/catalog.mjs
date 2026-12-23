import {
  GEM_CONTEXT_WINDOW,
  GEM_DEFAULT_EFFORT,
  GEM_DEFAULT_MODELS,
  GEM_EFFORTS,
  resolveGemModelChoice,
} from '../gem-runtime/index.ts';

export const HACHIMI_PROVIDER = 'hachimi';
export const HACHIMI_PROVIDER_NAME = 'Hachimi (Gemini Janus)';

const HACHIMI_INPUT_MODALITIES = Object.freeze(['text', 'image']);

export function listHachimiModelSpecs() {
  return GEM_DEFAULT_MODELS.map((m) => ({
    id: m.id,
    provider: HACHIMI_PROVIDER,
    name: `Hachimi ${m.name}`,
    description: m.desc,
    inputModalities: [...HACHIMI_INPUT_MODALITIES],
    context: { contextWindow: GEM_CONTEXT_WINDOW },
    ...(m.id === 'auto'
      ? {}
      : {
          reasoning: {
            efforts: GEM_EFFORTS.map((e) => ({
              id: e.id,
              name: e.label,
              description: e.desc,
            })),
            defaultEffort: GEM_DEFAULT_EFFORT,
          },
        }),
  }));
}

export function resolveHachimiModelSpec(modelId) {
  const specs = listHachimiModelSpecs();
  const exact = specs.find((m) => m.id === modelId);
  if (exact) return exact;
  const normalized = resolveGemModelChoice(null, modelId);
  return (
    specs.find((m) => m.id === normalized.id) || {
      id: String(modelId || 'neon'),
      provider: HACHIMI_PROVIDER,
      name: `Hachimi ${modelId}`,
      inputModalities: [...HACHIMI_INPUT_MODALITIES],
      context: { contextWindow: GEM_CONTEXT_WINDOW },
    }
  );
}

/**
 * Construct a DSH `LlmAdapter` subclass exposing the `hachimi` provider catalog
 * (`neon`, `carbon`, `helium`, `auto`) with image modality and native
 * `reasoning_effort` (`thought_level`) options.
 */
export function createHachimiAdapter(LlmAdapterBase) {
  return new (class HachimiCatalogAdapter extends LlmAdapterBase {
    providerInfo(provider) {
      return {
        id: provider,
        name: provider === HACHIMI_PROVIDER ? HACHIMI_PROVIDER_NAME : provider,
      };
    }

    async listModels(provider) {
      if (provider !== HACHIMI_PROVIDER) return [];
      return listHachimiModelSpecs().map(({ id, provider: p, name, description, inputModalities }) => ({
        id,
        provider: p,
        name,
        description,
        inputModalities,
      }));
    }

    async resolveModel(provider, model) {
      if (provider !== HACHIMI_PROVIDER) {
        return { provider, id: model, name: model };
      }
      const spec = resolveHachimiModelSpec(model);
      return {
        provider: HACHIMI_PROVIDER,
        id: model,
        name: spec.name,
        description: spec.description,
        inputModalities: [...spec.inputModalities],
        context: { ...spec.context },
        ...(spec.reasoning
          ? {
              reasoning: {
                efforts: spec.reasoning.efforts.map((e) => ({ ...e })),
                defaultEffort: spec.reasoning.defaultEffort,
              },
            }
          : {}),
      };
    }

    async *stream() {
      throw new Error(
        'hachimi models are executed by the dsh-hachimi Janus router and cannot be invoked through the default DSH LLM loop',
      );
    }
  })();
}

/**
 * Register the `hachimi` provider adapter on `ctx.llm`.
 */
export function registerHachimiCatalog(ctx, LlmAdapterBase) {
  const adapter = createHachimiAdapter(LlmAdapterBase);
  return ctx.llm.registerAdapter([HACHIMI_PROVIDER], adapter);
}
