/** @import { TerrainShape } from "../../geometry/terrain-shape.mjs"; */
/** @import { TerrainType } from "../../stores/terrain-types.mjs" */
/** @import { Signal } from "@preact/signals-core" */
import { computed, signal, untracked } from "@preact/signals-core";
import { showTerrainHeightOnTokenLayer$, showZonesAboveNonZones$, terrainAboveLowerTokens$, terrainHeightLayerVisibilityRadius$, terrainLayerAboveTilesDefault$, useFractionsForLabels$ } from "../../config/settings.mjs";
import { heightMapProviderId, moduleName, sceneFlags, settingNames, terrainHeightEditorControlName, tools } from "../../consts.mjs";
import { refreshAllTokenTerrainSort } from "../../automation/token-terrain-sort.mjs";
import { refreshElevationMarks } from "../../experimental/terrain-elevation-marks.mjs";
import { cursorWorldPosition$, invisibleTerrainTypes$, scenePerspectiveGraphicsDisabled$, sceneRenderAboveTilesChoice$ } from "../../stores/canvas.mjs";
import { activeControl$, activeTool$ } from "../../stores/scene-controls.mjs";
import { allTerrainShapes$ } from "../../stores/terrain-manager.mjs";
import { terrainTypesWithPreview$, terrainTypesWithPreviewMap$ } from "../../stores/terrain-types.mjs";
import { debug } from "../../utils/log.mjs";
import { abortableEffect, abortableSubscribe } from "../../utils/signal-utils.mjs";
import { TerrainShapeGraphic } from "./terrain-shape-graphic.mjs";

const { loadTexture } = foundry.canvas;
const { CanvasLayer } = foundry.canvas.layers;

/**
 * Layer for rendering terrain shapes to the canvas.
 */
export class TerrainHeightGraphicsLayer extends CanvasLayer {

	/** @type {Map<string, Map<TerrainShape, TerrainShapeGraphic>>} */
	#shapeGraphics = new Map();

	/** @type {Signal<PIXI.Sprite | null>} */
	_cursorRadiusMask$ = signal(null);

	/** @type {Signal<boolean>} */
	#isEditLayerActive$ = computed(() => activeControl$.value === terrainHeightEditorControlName);

	/** @type {Signal<boolean>} */
	#isHighlightingObjects$ = signal(false);

	/** @type {Map<string, Promise<PIXI.Texture>>} */
	_terrainTextures = new Map();

	/** @type {PIXI.Sprite | undefined} */
	#cursorRadiusMask;

	#marksDirty = false;

	cacheResolution = 1;

	/** @type {AbortController} */
	#tearDownController;

	#graphicSortLayer$ = computed(() => {
		const renderAboveTiles = sceneRenderAboveTilesChoice$.value ?? terrainLayerAboveTilesDefault$.value;
		return renderAboveTiles ? 510 : 490;
	});

	constructor() {
		super();
		this.eventMode = "static";

		Hooks.on("highlightObjects", this._onHighlightObjects.bind(this));
	}

	/** @returns {TerrainHeightGraphicsLayer | undefined} */
	static get current() {
		return canvas.terrainHeightGraphicsLayer;
	}

	get #allShapeGraphics() {
		return [...this.#shapeGraphics]
			.flatMap(([, graphics]) => [...graphics])
			.flatMap(([, graphic]) => graphic);
	}

	#cacheResolutionForZoom() {
		const limit = game.settings.get(moduleName, settingNames.terrainCacheResolution) || 1;
		if (!game.settings.get(moduleName, settingNames.terrainCacheAdaptive)) return limit;
		// Match the setting's half steps. Never supersample beyond the user's limit.
		const zoom = canvas.stage.scale.x;
		return Math.min(limit, Math.max(1, Math.ceil(zoom * 2) / 2));
	}

	_refreshCaches() {
		this.cacheResolution = this.#cacheResolutionForZoom();
		for (const graphic of this.#allShapeGraphics) graphic.refreshCache();
	}

	/** @override */
	_draw() {
		this.#tearDownController = new AbortController();
		const tearDownSignal = this.#tearDownController.signal;

		// Rebuilding a bitmap allocates a new render texture. Wait for zoom to
		// settle and ignore pans, including auto-panning during a token drag.
		this.cacheResolution = this.#cacheResolutionForZoom();
		let zoom = canvas.stage.scale.x;
		let resizeTimer;
		const panHook = Hooks.on("canvasPan", () => {
			if (zoom === canvas.stage.scale.x) return;
			zoom = canvas.stage.scale.x;
			clearTimeout(resizeTimer);
			resizeTimer = setTimeout(() => {
				if (this.cacheResolution !== this.#cacheResolutionForZoom()) this._refreshCaches();
			}, 300);
		});
		tearDownSignal.addEventListener("abort", () => {
			Hooks.off("canvasPan", panHook);
			clearTimeout(resizeTimer);
		});

		// When terrain types are changed, reload textures and redraw all the shapes
		abortableSubscribe(terrainTypesWithPreview$, terrainTypes => {
			this._reloadTextures(terrainTypes);
			this._redrawShapes(allTerrainShapes$.value);
		}, tearDownSignal);

		// As shapes are added and removed to the master list, add and remove them from the scene (saves doing a full
		// redraw of the entire scene when small changes are made)
		allTerrainShapes$.subscribe({
			add: this._addShapes.bind(this),
			remove: this._removeShapes.bind(this)
		}, { signal: tearDownSignal });

		// When a dependency of the shape visibility calculation changes, update the shape visibility.
		abortableEffect(() => this._updateShapesVisibility({ animate: true }), tearDownSignal);

		// When the mask radius changes, update the mask radius
		abortableEffect(() => this._updateMaskSprite(), tearDownSignal);

		// When a dependency of the mask visibility changes (is edit layer active, highlight objects), update mask
		abortableEffect(() => this._updateShapeMasks(), tearDownSignal);

		// When 'render above tiles' changes (scene or global setting), set the sort layer of all graphics
		abortableSubscribe(this.#graphicSortLayer$, sortLayer => {
			for (const graphic of this.#allShapeGraphics)
				graphic.sortLayer = sortLayer;
			canvas.primary.sortChildren();
		}, tearDownSignal);

		// When 'show zones above non-zones' setting changes, set the sort of all graphics
		abortableSubscribe(showZonesAboveNonZones$, showZonesAboveNonZones => {
			for (const graphic of this.#allShapeGraphics) {
				graphic.sort = graphic.terrainType.usesHeight
					? graphic.shape.top
					: showZonesAboveNonZones ? Number.MAX_SAFE_INTEGER : -1;
			}
			canvas.primary.sortChildren();
		}, tearDownSignal);

		abortableSubscribe(terrainAboveLowerTokens$, () => {
			refreshAllTokenTerrainSort();
			canvas.primary.sortChildren();
		}, tearDownSignal);

		let perspectiveGraphicsDisabled = !!canvas.scene?.getFlag(moduleName, sceneFlags.disablePerspectiveGraphics);
		abortableSubscribe(scenePerspectiveGraphicsDisabled$, disabled => {
			if (disabled === perspectiveGraphicsDisabled) return;
			perspectiveGraphicsDisabled = disabled;
			this._redrawAll();
		}, tearDownSignal);

		allTerrainShapes$.subscribe({ change: () => refreshAllTokenTerrainSort() }, { signal: tearDownSignal });

		// When 'use fractions' setting is changed, re-do the labels
		abortableSubscribe(useFractionsForLabels$, () => {
			for (const graphic of this.#allShapeGraphics)
				graphic._redrawLabel();
		}, tearDownSignal);

		// Shapes draw before iso rotates the stage, so re-do labels next frame to catch the skew
		requestAnimationFrame(() => {
			if (this.#tearDownController?.signal.aborted) return;
			for (const graphic of this.#allShapeGraphics)
				graphic._redrawLabel();
			this._refreshElevationMarks();
		});

		this.on("globalpointermove", this._onGlobalPointerMove);
	}

	/** @override */
	_tearDown() {
		this.#tearDownController.abort();
		this._clearShapes();
		this.off("globalpointermove", this._onGlobalPointerMove);
	}

	// Limit mouse updates to 30fps
	/** @type {(event: PIXI.FederatedPointerEvent) => void} */
	_onGlobalPointerMove = foundry.utils.throttle(event => {
		const pos = this.toLocal(event.data.global);
		cursorWorldPosition$.value = pos;
		this.#cursorRadiusMask?.position.set(pos.x, pos.y);
	}, 1000 / 60);

	/** Redraws every shape currently on the scene. */
	_redrawAll() {
		this._redrawShapes(allTerrainShapes$.value);
	}

	/**
	 * Redraws the graphics layer using the supplied height map data.
	 * @param {TerrainShape[]} terrainData
	 */
	_redrawShapes(terrainData) {
		// If there are no shapes on the map, just clear it and return
		if (terrainData.length === 0) {
			this._clearShapes();
			return;
		}

		this._clearShapes();
		this._addShapes(terrainData);
	}

	/** @param {TerrainShape[]} newShapes */
	async _addShapes(newShapes) {
		const newShapeGraphics = [];
		for (const shape of newShapes) {
			const terrainType = terrainTypesWithPreviewMap$.value.get(shape.terrainTypeId);
			if (!terrainType) continue;

			let providerGraphics = this.#shapeGraphics.get(shape._providerId);
			if (!providerGraphics) {
				providerGraphics = new Map();
				this.#shapeGraphics.set(shape._providerId, providerGraphics);
			}

			const shapeGraphic = new TerrainShapeGraphic(this, shape);
			shapeGraphic.sortLayer = this.#graphicSortLayer$.value;
			// Must match the showZonesAboveNonZones subscriber, or newly painted shapes sort differently to loaded ones
			shapeGraphic.sort = terrainType.usesHeight
				? shape.top
				: showZonesAboveNonZones$.value ? Number.MAX_SAFE_INTEGER : -1;
			providerGraphics.set(shape, shapeGraphic);
			canvas.primary.addChild(shapeGraphic);
			newShapeGraphics.push(shapeGraphic);
		}

		this._updateShapeMasks({ shapes: newShapeGraphics });
		this._updateShapesVisibility({ shapes: newShapeGraphics, animate: false });

		// Synchronous, so each graphic has its surroundings before its async draw finishes
		this.#marksDirty = false;
		this._refreshElevationMarks();
	}

	/** @param {TerrainShape[]} removedShapes */
	async _removeShapes(removedShapes) {
		for (const shape of removedShapes) {
			const providerGraphics = this.#shapeGraphics.get(shape._providerId);
			const graphic = providerGraphics?.get(shape);
			if (!graphic) continue;

			providerGraphics.delete(shape);
			graphic._destroy();
			canvas.primary.removeChild(graphic);
			graphic.destroy({ children: true });
		}

		// One paint stroke fires remove then add, and the add refreshes synchronously
		this.#marksDirty = true;
		Promise.resolve().then(() => {
			if (!this.#marksDirty || this.#tearDownController?.signal.aborted) return;
			this.#marksDirty = false;
			this._refreshElevationMarks();
		});
	}

	/**
	 * Tells every graphic what now surrounds it, so that shapes standing in another shape's hole only wall the part of
	 * themselves that stands above it. Graphics whose surroundings did not change ignore this.
	 */
	_refreshElevationMarks() {
		refreshElevationMarks([...this.#allShapeGraphics]);
	}

	_clearShapes() {
		for (const graphic of this.#allShapeGraphics) {
			graphic._destroy();
			canvas.primary.removeChild(graphic);
			graphic.destroy({ children: true });
		}
		this.#shapeGraphics.clear();
	}

	/** @param {TerrainType[]} terrainTypes */
	_reloadTextures(terrainTypes) {
		this._terrainTextures = new Map(terrainTypes
			.filter(type => type.fillTexture?.length)
			.map(type => [type.id, loadTexture(type.fillTexture)]));
	}

	/**
	 * @param {Object} [options]
	 * @param {TerrainShapeGraphic[]} [options.shapes] If provided, only updates these shapes
	 * @param {boolean} [options.animate]
	*/
	async _updateShapesVisibility({ shapes, animate = true } = {}) {
		// If the THT editing layer is active (excluding the visibility tool), then we want to show all (and only) THT
		// shapes. I.E. don't include shapes from other providers.
		const showAllAndOnlyThtShapes = this.#isEditLayerActive$.value
			&& activeTool$.value !== tools.terrainVisibility;

		// Read these signals outside the loop to ensure they are still tracked, even if no shapes are on the scene
		const showTerrainHeightOnTokenLayer = showTerrainHeightOnTokenLayer$.value;
		const invisibleTerrainTypes = invisibleTerrainTypes$.value;

		await Promise.all((shapes ?? [...this.#allShapeGraphics]).map(s => s._setVisible(
			showAllAndOnlyThtShapes
				// If only showing THT shapes, can just check the shape's provider ID
				? s.shape._providerId === heightMapProviderId

				// Otherwise, shapes should be visible if (THT is turned on for other layers or the terrain type is
				// always visible) AND that terrain type is not hidden on this scene
				: (showTerrainHeightOnTokenLayer || s.terrainType.isAlwaysVisible)
				&& !invisibleTerrainTypes.has(s.terrainType.id),
			animate
		)));
	}

	/**
	 * Updates the mask on the shape graphics.
	 * @param {Object} [options]
	 * @param {TerrainShapeGraphic[]} [options.shapes] If provided, only updates the mask on these shapes
	 */
	_updateShapeMasks({ shapes } = {}) {
		// Ensure we track this OUTSIDE of the for loop, otherwise when setting up the initial effect, if there are no
		// shapes, then the effect won't know to track these signals.
		const isEditLayerActive = this.#isEditLayerActive$.value;
		const isHighlightingObjects = this.#isHighlightingObjects$.value;

		for (const shape of shapes ?? this.#allShapeGraphics) {
			const hasMask = !shape.terrainType.isAlwaysVisible
				&& !isEditLayerActive
				&& !isHighlightingObjects;

			shape.mask = hasMask ? this.#cursorRadiusMask ?? null : null;
		}
	}

	/**
	 * Updates the radius of the mask sprite applied to shapes.
	 */
	_updateMaskSprite() {
		// If the THT layer is active, or the user is clicking the highlight objects button, then always show the entire
		// map (radius = 0). Otherwise, use the configured value.
		let radius = terrainHeightLayerVisibilityRadius$.value;

		debug(`Updating terrain height layer graphics mask size to ${radius}`);

		// If there was a previous mask sprint, remove it as the mask from all shapes and remove it from the canvas
		if (this.#cursorRadiusMask) {
			for (const shape of this.#allShapeGraphics)
				shape.mask = null;

			canvas.primary.removeChild(this.#cursorRadiusMask);
		}

		// Stop here the mas radius is 0 (i.e. no mask to be drawn)
		if (radius <= 0) {
			this.#cursorRadiusMask = null;
			return;
		}

		// Create a radial gradient texture
		radius *= canvas.grid.size;

		const canvasElement = document.createElement("canvas");
		canvasElement.width = canvasElement.height = radius * 2;

		const context = canvasElement.getContext("2d");
		const gradient = context.createRadialGradient(radius, radius, 0, radius, radius, radius);
		gradient.addColorStop(0.8, "rgba(255, 255, 255, 1)");
		gradient.addColorStop(1, "rgba(255, 255, 255, 0)");

		context.fillStyle = gradient;
		context.fillRect(0, 0, radius * 2, radius * 2);

		const texture = PIXI.Texture.from(canvasElement);

		// Create sprite
		const initialPos = cursorWorldPosition$.peek();
		this.#cursorRadiusMask = new PIXI.Sprite(texture);
		this.#cursorRadiusMask.anchor.set(0.5);
		this.#cursorRadiusMask.position.set(initialPos.x, initialPos.y);
		canvas.primary.addChild(this.#cursorRadiusMask);

		// Define 'renderable' as false always. Renderable controls whether the sprint will actually be drawn to the
		// screen. We never want this as it's only to be used as a mask.
		// We use defineProperty to make it effectively read-only because PIXI will update this flag when adding or
		// removing the sprint as a mask on other shapes and we never want it to accidently be set to true.
		Object.defineProperty(this.#cursorRadiusMask, "renderable", { get: () => false, set: () => {} });

		// Set mask on shapes
		untracked(() => this._updateShapeMasks());
	}

	_onHighlightObjects(active) {
		// When using the "highlight objects" keybind, if the user has the radius option enabled and we're on the token
		// layer, show the entire height map
		this.#isHighlightingObjects$.value = canvas.activeLayer.name === "TokenLayer" && active;
	}
}
