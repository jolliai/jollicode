import { batch, createEffect, createMemo, on } from "solid-js"
import { createStore } from "solid-js/store"
import type { ComposerControls } from "./adapter"
import { useLocal, type ModelKey, type ModelSelection } from "@/providers/models/selection"
import { useWorkspaceLocation } from "@/workspaces/location"
import { useProviders } from "@/providers/catalog/providers"
import { useData } from "@/runtime/server/current"
import { normalizeAgentList, normalizeProviderList } from "@/runtime/server/global-sync/utils"
import { useModels } from "@/providers/models/models"
import {
  cycleModelVariant,
  durableVariantSelection,
  getConfiguredAgentVariant,
  INHERIT_VARIANT,
  resolveModelVariant,
  variantSelectionFrom,
} from "@/providers/models/variant"
import { cycleModelSpeed } from "@/providers/models/speed"
import type { AgentChoices } from "@/providers/models/selection-machine"
import { useComposerState } from "./persistence"
import { useConfiguredModel } from "@/providers/models/configured"
import { useGlobal } from "@/runtime/server/runtime"
import { composerModelLabelKey, composerModelLabels, composerProviderName } from "./model-label"

// Narrows what a composer offers to the models `allows` accepts: the picker, favorites and recent lists, a pick, a
// speed (which is another model), and cycling. `speedModel` names the model a speed of the current one runs as.
export function allowedModelSelection<T extends ModelSelection>(
  selection: T,
  allows: (model: ModelKey) => boolean,
  speedModel: (model: ModelKey, speed: string | undefined) => ModelKey | undefined,
): T {
  const listed = <M extends { id: string; provider: { id: string } } | undefined>(item: M) =>
    !!item && allows({ providerID: item.provider.id, modelID: item.id })

  const set = (picked: ModelKey | undefined, options?: { recent?: boolean }) => {
    if (picked && !allows(picked)) return
    selection.set(picked, options)
  }

  const speedAllowed = (speed: string | undefined) => {
    const item = selection.key()
    const target = item && speedModel(item, speed)

    return !target || allows(target)
  }

  const recent = () => selection.recent().filter(listed)

  return {
    ...selection,
    list: () => selection.list().filter(listed),
    recent,
    favorite: { ...selection.favorite, list: () => selection.favorite.list().filter(listed) },
    set,
    ...(selection.speed && { speed: narrowSpeed(selection.speed, speedAllowed) }),
    // Steps through the recent models this composer allows.
    cycle: (direction: 1 | -1) => {
      const items = recent()
      const item = (selection.standard ?? selection.current)()

      if (!item || items.length === 0) return

      const index = items.findIndex((entry) => entry?.provider.id === item.provider.id && entry?.id === item.id)

      const next =
        items[
          index === -1 ? (direction === 1 ? 0 : items.length - 1) : (index + direction + items.length) % items.length
        ]

      if (next) set({ providerID: next.provider.id, modelID: next.id })
    },
  }
}

// A selection's speeds, keeping only those that run as an allowed model.
function narrowSpeed(
  speed: NonNullable<ModelSelection["speed"]>,
  allowed: (speed: string | undefined) => boolean,
): NonNullable<ModelSelection["speed"]> {
  const list = () => speed.list().filter((item) => allowed(item.id))

  const set = (value: string | undefined) => {
    if (allowed(value)) speed.set(value)
  }

  return {
    ...speed,
    list,
    set,
    cycle: () => {
      const items = list()

      if (items.length > 0) set(cycleModelSpeed(speed.current(), items))
    },
  }
}

export function createComposerControls(input: { model?: ModelSelection; allows?: (model: ModelKey) => boolean } = {}) {
  const local = useLocal()
  const sdk = useWorkspaceLocation()
  const data = useData()
  const providers = useProviders(() => sdk().directory)
  const models = useGlobal().models
  const speeds = useModels()

  const modelLabels = createMemo(() =>
    composerModelLabels(
      providers.all(),
      providers.connected().map((provider) => provider.id),
    ),
  )

  const loading = () => {
    const selection = input.model ?? local.model

    return (
      !selection.ready() || data.location.agent.list({ directory: sdk().directory }) === undefined || !providers.ready()
    )
  }

  // Until this Location's catalog loads, the default Location's or one visited earlier nearly always lists the same
  // model, so it names the chips; the loaded names then replace them in place.
  const preview = createMemo(() => {
    if (!loading()) return
    const expected = (input.model ?? local.model).preview?.()

    if (!expected) return

    const catalogs = providers.ready()
      ? [
          {
            all: providers.all(),
            connected: providers.connected().map((provider) => provider.id),
          },
        ]
      : [undefined, ...data.session.list().map((item) => item.location)].map((location) => {
          const provider = data.location.provider.list(location)
          const catalog = data.location.model.list(location)

          if (!provider || !catalog) return
          const normalized = normalizeProviderList(provider, catalog)

          return { all: normalized.all, connected: normalized.connected }
        })

    const match = catalogs
      .map(
        (catalog) =>
          catalog && {
            ...catalog,
            model: catalog.all.get(expected.model.providerID)?.models[expected.model.modelID],
          },
      )
      .find((item) => !!item?.model)

    if (!match?.model) return
    const variants = Object.keys(match.model.variants ?? {})

    return {
      provider: composerProviderName(expected.model.providerID, match.all, match.connected),
      model: match.model.name.replace("(latest)", "").trim(),
      label: composerModelLabels(match.all, match.connected).get(
        composerModelLabelKey(expected.model.providerID, expected.model.modelID),
      ),
      variants,
      variant:
        resolveModelVariant({
          variants,
          selected: expected.selected,
          configured: undefined,
          preferred: models.store.variant?.[`${expected.model.providerID}/${expected.model.modelID}`],
        }) ?? "default",
    }
  })

  return createMemo<ComposerControls>(() => {
    const source = input.model ?? local.model
    const allows = input.allows

    const selection = allows
      ? allowedModelSelection(source, allows, (item, speed) => speeds.speed.model(item, speed))
      : source

    const key = selection.key()

    return {
      agents: {
        available: normalizeAgentList(data.location.agent.list({ directory: sdk().directory }) ?? []),
        options: local.agent.list().map((agent) => agent.name),
        current: local.agent.current()?.name ?? "",
        visible: local.agent.visible(),
        select: local.agent.set,
      },
      model: {
        selection,
        providerName:
          key &&
          composerProviderName(
            key.providerID,
            providers.all(),
            providers.connected().map((provider) => provider.id),
          ),
        label: key && modelLabels().get(composerModelLabelKey(key.providerID, key.modelID)),
        paid: providers.paid().length > 0,
        // The session's model applies only to its agent, so resolve agents before showing a model.
        loading: loading(),
        preview: preview(),
      },
    }
  })
}

export function createComposerModelSelection(input: {
  agent: () => { name: string; model?: ModelKey; variant?: string } | undefined
  // A built-in's rules for the draft: which models it may start with, and the one it prefers when none was picked.
  policy?: () => { allows?: (model: ModelKey) => boolean; preferred?: () => ModelKey | undefined } | undefined
}) {
  const sdk = useWorkspaceLocation()
  const models = useModels()
  const local = useLocal()
  const prompt = useComposerState()
  const configuredModel = useConfiguredModel()
  const [remembered, setRemembered] = createStore<Record<string, ModelKey | undefined>>({})
  createEffect(
    on(
      () => input.agent()?.name,
      (name, previous) => {
        if (!name || !previous || name === previous) return
        batch(() => {
          const model = prompt.model.current()
          setRemembered(previous, model ? { providerID: model.providerID, modelID: model.modelID } : undefined)
          prompt.model.set(remembered[name] ? { ...remembered[name] } : undefined)
        })
      },
    ),
  )
  const providers = useProviders(() => sdk().directory)
  const connected = createMemo(() => new Set(providers.connected().map((item) => item.id)))

  const allowed = (model: ModelKey) => input.policy?.()?.allows?.(model) ?? true

  const valid = (model: Pick<ModelKey, "providerID" | "modelID">) => {
    const provider = providers.all().get(model.providerID)

    return !!provider?.models[model.modelID] && connected().has(model.providerID) && allowed(model)
  }

  const recent = () => models.recent.list().find(valid)

  // The first model of a connected provider, skipping those the draft's rules leave out. Stops at the first model
  // allowed, so a provider with thousands of models is neither copied nor walked past it.
  const fallback = () =>
    providers.connected().reduce<ModelKey | undefined>((found, provider) => {
      if (found) return found

      const model = Object.values(provider.models).find((item) =>
        allowed({ providerID: provider.id, modelID: item.id }),
      )

      return model && { providerID: provider.id, modelID: model.id }
    }, undefined)

  // A model the person picked comes first; a built-in's preferred model then comes before the agent's default. Each
  // is read only while none before it resolved.
  const candidates = [
    () => prompt.model.current(),
    () => input.policy?.()?.preferred?.(),
    () => input.agent()?.model,
    () => configuredModel(),
    recent,
    fallback,
  ]

  const key = () => {
    if (!configuredModel.ready()) return

    return candidates.reduce<ModelKey | undefined>((found, read) => {
      if (found) return found
      const item = read()

      return item && valid(item) ? item : undefined
    }, undefined)
  }

  // Whether the model the draft resolves to is one the person picked, rather than a default.
  const explicit = () => {
    const picked = prompt.model.current()

    return !!picked && valid(picked)
  }

  const current = () => {
    const item = key()

    return item ? models.find(item) : undefined
  }

  const recentModels = createMemo(() =>
    models.recent
      .list()
      .map(models.find)
      .filter((item): item is NonNullable<typeof item> => !!item),
  )

  const favoriteModels = createMemo(() =>
    models.favorite
      .list()
      .map(models.find)
      .filter((item): item is NonNullable<typeof item> => !!item),
  )

  const currentKey = () => {
    const item = current()

    return item && { providerID: item.provider.id, modelID: item.id }
  }

  const selection = {
    trackSessionCommit: local.model.trackSessionCommit,
    remembered: (): AgentChoices =>
      Object.fromEntries(
        Object.entries(remembered).flatMap(([name, model]) =>
          model ? [[name, { providerID: model.providerID, modelID: model.modelID, variant: INHERIT_VARIANT }]] : [],
        ),
      ),
    ready: Object.assign(() => models.ready() && configuredModel.ready(), { promise: models.ready.promise }),
    key,
    current,
    explicit,
    standard() {
      const item = currentKey()

      return item && models.find(models.standard(item))
    },
    recent: recentModels,
    favorite: { list: favoriteModels, toggle: models.favorite.toggle },
    list: models.listed,
    speed: {
      list() {
        const item = currentKey()

        return item ? models.speed.list(item) : []
      },
      current() {
        const item = currentKey()

        return item && models.speed.of(item)
      },
      set(value: string | undefined) {
        batch(() => {
          const item = currentKey()
          const target = item && models.speed.model(item, value)

          if (!target) return
          models.speed.remember(target, value)
          selection.set(target)
        })
      },
      cycle() {
        const items = selection.speed.list()

        if (items.length === 0) return
        selection.speed.set(cycleModelSpeed(selection.speed.current(), items))
      },
    },
    cycle(direction: 1 | -1) {
      const items = recentModels()
      const item = selection.standard()

      if (!item) return
      const index = items.findIndex((entry) => entry.provider.id === item.provider.id && entry.id === item.id)

      const next =
        items[
          index === -1 ? (direction === 1 ? 0 : items.length - 1) : (index + direction + items.length) % items.length
        ]

      if (next) selection.set({ providerID: next.provider.id, modelID: next.id })
    },
    set(picked: ModelKey | undefined, options?: { recent?: boolean }) {
      batch(() => {
        if (picked && !valid(picked)) return
        // A model runs at the speed last used with it.
        const item = picked && models.speed.remembered(picked)
        const previous = currentKey()
        const prompted = prompt.model.current()

        // Keep explicit choices across speeds, but resolve inherited variants for the target.
        const same =
          item &&
          previous &&
          models.standard(previous).modelID === models.standard(item).modelID &&
          previous.providerID === item.providerID

        prompt.model.set(
          item ? { ...item, variant: same && prompted && valid(prompted) ? prompted.variant : undefined } : undefined,
        )

        if (!item) return
        models.setVisibility(item, true)

        if (options?.recent) models.recent.push(item)
      })
    },
    visible: models.visible,
    setVisibility: models.setVisibility,
    variant: {
      configured(model = current()) {
        if (!model) return

        const key = { providerID: model.provider.id, modelID: model.id }
        const target = { ...key, baseModelID: models.standard(key).modelID, variants: model.variants }
        const global = configuredModel()

        return (
          getConfiguredAgentVariant({ agent: input.agent(), model: target }) ??
          getConfiguredAgentVariant({ agent: { model: global, variant: global?.variant }, model: target })
        )
      },
      current(item?: ModelKey) {
        const model = item ? models.find(item) : current()
        const same = !item || (current()?.provider.id === item.providerID && current()?.id === item.modelID)
        const prompted = prompt.model.current()
        const configured = this.configured(model)

        return resolveModelVariant({
          variants: Object.keys(model?.variants ?? {}),
          selected: same && prompted && valid(prompted) ? variantSelectionFrom(prompted.variant) : INHERIT_VARIANT,
          configured,
          preferred: model
            ? models.variant.get(
                { providerID: model.provider.id, modelID: model.id },
                { siblingFallback: configured === undefined },
              )
            : undefined,
        })
      },
      list() {
        return Object.keys(current()?.variants ?? {})
      },
      set(value: string | undefined) {
        batch(() => {
          const model = current()

          if (!model) return
          prompt.model.set({ providerID: model.provider.id, modelID: model.id, variant: value ?? null })
          models.variant.set({ providerID: model.provider.id, modelID: model.id }, value)
        })
      },
      cycle() {
        const variants = this.list()

        if (variants.length === 0) return
        this.set(
          cycleModelVariant({
            variants,
            selected: durableVariantSelection(this.current()),
            configured: undefined,
          }),
        )
      },
    },
  }

  return selection satisfies ModelSelection
}
