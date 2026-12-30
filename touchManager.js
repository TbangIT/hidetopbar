/**
 * This file is part of Hide Top Bar
 *
 * Copyright 2026 Thomas Vogt, tbang
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Convenience from './convenience.js';

const DEBUG = Convenience.DEBUG;
const PanelBox = Main.layoutManager.panelBox;

// Top-right touch swipe band (75%-93% of primary monitor width)
const TOUCH_ZONE_HEIGHT_PX = 36;
const TOUCH_ZONE_X_START = 0.75;
const TOUCH_ZONE_X_END = 0.93;
const TOUCH_PAN_BEGIN_THRESHOLD_PX = 4;
const TOUCH_SWIPE_TRIGGER_PX = 12;
const TOUCH_HOLD_MS = 4000;
const TOUCH_KEEP_NATIVE_UNFULLSCREEN = false;

// Top-left hot corner: opening Activities during drag and drop
const TOUCH_HOT_CORNER_SIZE = 80;
const TOUCH_HOT_CORNER_DELAY_MS = 500;

export class TouchManager {
    constructor(panelVisibilityManager, settings) {
        this._pvm = panelVisibilityManager;
        this._settings = settings;
        this._signalsHandler = new Convenience.GlobalSignalsHandler();

        this._touchActive = false;
        this._dndHotCornerActive = false;

        this._touchHoldTimeoutId = 0;
        this._touchHotCornerTimeoutId = 0;
        this._touchSavedIntellihideBlock = null;

        this._panGesture = null;
        this._panGestureSignals = [];
        this._gestureRecognizing = false;
        this._panTriggered = false;
        this._touchGrab = null;

        this._dragMonitor = null;
        this._xdndEndId = 0;

        this._unfullscreenGesture = null;
        this._unfullscreenNotifyId = 0;
        this._panelDragGesture = null;
        this._panelDragMayRecognizeId = 0;
        this._origGetDraggableWindow = null;
        this._origOnWindowDragGestureRecognize = null;
        this._capturedEventId = 0;

        this._overviewDragSignals = [];
        this._overviewVisibilitySignals = [];

        this._signalsHandler.addWithLabel('settings',
            [
                this._settings,
                'changed::enable-touch-swipe',
                this._updateSettings.bind(this),
            ],
            [
                this._settings,
                'changed::enable-touch-dnd-hot-corner',
                this._updateSettings.bind(this),
            ]
        );

        this._updateSettings();
    }

    _updateSettings() {
        const wantSwipe = this._settings.get_boolean('enable-touch-swipe');
        const wantDnd = this._settings.get_boolean('enable-touch-dnd-hot-corner');

        if (wantSwipe && !this._touchActive)
            this._initTouchSwipe();
        else if (!wantSwipe && this._touchActive)
            this._destroyTouchSwipe();

        if (wantDnd && !this._dndHotCornerActive)
            this._initDndHotCorner();
        else if (!wantDnd && this._dndHotCornerActive)
            this._destroyDndHotCorner();
    }

    _initTouchSwipe() {
        this._touchActive = true;

        // Native GNOME 50/51 Clutter.PanGesture in CAPTURE phase on global.stage:
        // - Accepts only single-finger TOUCH_BEGIN in the top-right band (ignores
        //   mouse/trackpad completely).
        // - Vertical-only axis (PanAxis.Y): horizontal tab drags never recognize.
        // - On vertical recognition (>= begin_threshold), Clutter sends wl_touch.cancel
        //   to the underlying Wayland app and owns the finger exclusively until lift.
        this._panGesture = new Clutter.PanGesture({
            pan_axis: Clutter.PanAxis.Y,
            begin_threshold: TOUCH_PAN_BEGIN_THRESHOLD_PX,
            min_n_points: 1,
            max_n_points: 1,
        });

        this._panGestureSignals = [
            this._panGesture.connect('should-handle-sequence', (_gesture, event) => {
                if (!event || event.type() !== Clutter.EventType.TOUCH_BEGIN)
                    return false;

                if (this._panGesture.state === Clutter.GestureState.RECOGNIZING)
                    return false;

                if (!this._pvm._panelIsHidden() || !this._touchSwipeAllowed())
                    return false;

                const [x, y] = event.get_coords();
                if (!this._inTouchZone(x, y) || this._isExtensionUiAt(x, y))
                    return false;

                this._panTriggered = false;
                return true;
            }),
            this._panGesture.connect('may-recognize', () => {
                return this._pvm._panelIsHidden() && this._touchSwipeAllowed();
            }),
            this._panGesture.connect('recognize', () => {
                const delta = this._panGesture.get_accumulated_delta_abs();
                if (delta && delta.get_y() < 0) {
                    this._panGesture.cancel();
                    return;
                }
                this._gestureRecognizing = true;
                this._acquireTouchGrab();
                this._updateInhibitions();
                this._checkPanTrigger();
            }),
            this._panGesture.connect('pan-update', () => {
                this._checkPanTrigger();
            }),
            this._panGesture.connect('end', () => {
                this._gestureRecognizing = false;
                this._panTriggered = false;
                this._releaseTouchGrab();
                this._updateInhibitions();
            }),
            this._panGesture.connect('cancel', () => {
                this._gestureRecognizing = false;
                this._panTriggered = false;
                this._releaseTouchGrab();
                this._updateInhibitions();
            }),
        ];

        global.stage.add_action_full(
            'hidetopbar-touch-swipe-top',
            Clutter.EventPhase.CAPTURE,
            this._panGesture
        );

        if (Main.overview) {
            this._overviewVisibilitySignals = [
                Main.overview.connect('showing', () => this.syncVisibility()),
                Main.overview.connect('hiding', () => this.syncVisibility()),
            ];
        }

        this._inhibitPanelWindowDrag();
        this._updateInhibitions();

        // Passive listener: dismisses the touch-revealed top bar when tapping outside it
        this._capturedEventId = global.stage.connect(
            'captured-event',
            (_stage, event) => this._handleCapturedEvent(event)
        );
    }

    _checkPanTrigger() {
        if (this._panTriggered || !this._panGesture || !this._pvm._panelIsHidden())
            return;

        // get_accumulated_delta_abs() returns a Graphene.Vec2 (use .get_y(), not .y)
        const delta = this._panGesture.get_accumulated_delta_abs();
        const dy = delta ? delta.get_y() : 0;

        if (dy >= TOUCH_SWIPE_TRIGGER_PX) {
            this._panTriggered = true;
            this._triggerTouchShow('pan-gesture');
        } else if (dy <= -TOUCH_PAN_BEGIN_THRESHOLD_PX) {
            this._panGesture.cancel();
        }
    }

    _acquireTouchGrab() {
        if (this._touchGrab)
            return;
        try {
            this._touchGrab = global.stage.grab(global.stage);
        } catch (e) {
            DEBUG(`TouchManager._acquireTouchGrab failed: ${e}`);
            this._touchGrab = null;
        }
    }

    _releaseTouchGrab() {
        if (!this._touchGrab)
            return;
        try {
            this._touchGrab.dismiss();
        } catch (_) {}
        this._touchGrab = null;
    }

    _destroyTouchSwipe() {
        this._touchActive = false;
        this._gestureRecognizing = false;
        this._panTriggered = false;
        this._releaseTouchGrab();

        if (this._overviewVisibilitySignals.length > 0) {
            for (const id of this._overviewVisibilitySignals) {
                if (id && Main.overview)
                    Main.overview.disconnect(id);
            }
            this._overviewVisibilitySignals = [];
        }

        if (this._panGesture) {
            for (const id of this._panGestureSignals) {
                if (id)
                    this._panGesture.disconnect(id);
            }
            this._panGestureSignals = [];
            global.stage.remove_action(this._panGesture);
            this._panGesture = null;
        }

        if (this._capturedEventId) {
            global.stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
        }

        if (this._touchHoldTimeoutId) {
            GLib.source_remove(this._touchHoldTimeoutId);
            this._touchHoldTimeoutId = 0;
        }

        if (this._unfullscreenGesture) {
            if (this._unfullscreenNotifyId) {
                this._unfullscreenGesture.disconnect(this._unfullscreenNotifyId);
                this._unfullscreenNotifyId = 0;
            }
            this._unfullscreenGesture.enabled = this._gnomeWantsUnfullscreenGesture();
            this._unfullscreenGesture = null;
        }

        if (this._origOnWindowDragGestureRecognize) {
            Main.panel._onWindowDragGestureRecognize = this._origOnWindowDragGestureRecognize;
            this._origOnWindowDragGestureRecognize = null;
        }
        if (this._origGetDraggableWindow) {
            Main.panel._getDraggableWindowForPosition = this._origGetDraggableWindow;
            this._origGetDraggableWindow = null;
        }
        if (this._panelDragGesture) {
            this._panelDragGesture.enabled = true;
            if (this._panelDragMayRecognizeId) {
                this._panelDragGesture.disconnect(this._panelDragMayRecognizeId);
                this._panelDragMayRecognizeId = 0;
            }
            this._panelDragGesture = null;
        }
    }

    _initDndHotCorner() {
        this._dndHotCornerActive = true;

        this._dragMonitor = {
            dragMotion: (dragEvent) => {
                if (Main.overview.visible) {
                    this._cancelTouchHotCorner();
                    return DND.DragMotionResult.CONTINUE;
                }

                if (this._inTouchHotCorner(dragEvent.x, dragEvent.y)) {
                    if (!this._touchHotCornerTimeoutId) {
                        this._touchHotCornerTimeoutId = GLib.timeout_add(
                            GLib.PRIORITY_DEFAULT,
                            TOUCH_HOT_CORNER_DELAY_MS,
                            () => {
                                this._touchHotCornerTimeoutId = 0;
                                if (!Main.overview.visible)
                                    Main.overview.show();
                                return GLib.SOURCE_REMOVE;
                            }
                        );
                    }
                } else {
                    this._cancelTouchHotCorner();
                }
                return DND.DragMotionResult.CONTINUE;
            },
            dragDrop: () => {
                this._cancelTouchHotCorner();
                return DND.DragDropResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._dragMonitor);

        this._overviewDragSignals = [];
        if (Main.xdndHandler) {
            this._xdndEndId = Main.xdndHandler.connect('drag-end', () => {
                this._cancelTouchHotCorner();
            });
        }
        if (Main.overview) {
            this._overviewDragSignals = [
                Main.overview.connect('item-drag-end', () => this._cancelTouchHotCorner()),
                Main.overview.connect('item-drag-cancelled', () => this._cancelTouchHotCorner()),
                Main.overview.connect('window-drag-end', () => this._cancelTouchHotCorner()),
                Main.overview.connect('window-drag-cancelled', () => this._cancelTouchHotCorner()),
            ];
        }
    }

    _destroyDndHotCorner() {
        this._dndHotCornerActive = false;
        this._cancelTouchHotCorner();

        if (this._dragMonitor) {
            DND.removeDragMonitor(this._dragMonitor);
            this._dragMonitor = null;
        }
        if (this._xdndEndId && Main.xdndHandler) {
            Main.xdndHandler.disconnect(this._xdndEndId);
            this._xdndEndId = 0;
        }
        if (this._overviewDragSignals.length > 0) {
            for (const id of this._overviewDragSignals) {
                if (id && Main.overview)
                    Main.overview.disconnect(id);
            }
            this._overviewDragSignals = [];
        }
    }

    onMonitorsChanged() {
        this._cancelTouchHotCorner();
        if (this._unfullscreenGesture) {
            if (this._unfullscreenNotifyId) {
                this._unfullscreenGesture.disconnect(this._unfullscreenNotifyId);
                this._unfullscreenNotifyId = 0;
            }
            this._unfullscreenGesture = null;
        }
        this.syncVisibility();
    }

    updateGeometry() {
        this.syncVisibility();
    }

    syncVisibility(_forceVisible) {
        if (!this._touchActive)
            return;
        this._updateInhibitions();
    }

    _monitorForTouch() {
        return Main.layoutManager.primaryMonitor ??
            Main.layoutManager.monitors[0] ?? null;
    }

    _inTouchZone(x, y) {
        const monitor = this._monitorForTouch();
        if (!monitor)
            return false;
        const panelH = (PanelBox.height > 20 && PanelBox.height <= 48)
            ? PanelBox.height
            : TOUCH_ZONE_HEIGHT_PX;
        const zoneHeight = Math.max(TOUCH_ZONE_HEIGHT_PX, panelH);
        return y >= monitor.y &&
               y <= monitor.y + zoneHeight &&
               x >= monitor.x + monitor.width * TOUCH_ZONE_X_START &&
               x <= monitor.x + monitor.width * TOUCH_ZONE_X_END;
    }

    _touchSwipeAllowed() {
        if (Main.overview.visible)
            return false;
        if (Main.modalCount > 0)
            return false;
        if (Main.panel.menuManager.activeMenu)
            return false;
        const modalGroup = Main.layoutManager.modalDialogGroup;
        if (modalGroup && modalGroup.get_children().some(c => c.visible && c.opacity > 0))
            return false;
        return true;
    }

    _isExtensionUiAt(x, y) {
        const modalGroup = Main.layoutManager.modalDialogGroup;
        if (modalGroup) {
            for (const child of modalGroup.get_children()) {
                if (child.visible && child.opacity > 0) {
                    const extents = child.get_transformed_extents();
                    const point = new Graphene.Point({ x, y });
                    if (extents.contains_point(point))
                        return true;
                }
            }
        }
        if (Main.panel.menuManager.activeMenu)
            return true;
        const tray = Main.messageTray;
        if (tray && tray._bannerBin && tray._bannerBin.visible) {
            const extents = tray._bannerBin.get_transformed_extents();
            const point = new Graphene.Point({ x, y });
            if (extents.contains_point(point))
                return true;
        }
        return false;
    }

    _cancelTouchHotCorner() {
        if (this._touchHotCornerTimeoutId) {
            GLib.source_remove(this._touchHotCornerTimeoutId);
            this._touchHotCornerTimeoutId = 0;
        }
    }

    _inTouchHotCorner(x, y) {
        const monitor = this._monitorForTouch();
        if (!monitor)
            return false;
        return x >= monitor.x &&
               x <= monitor.x + TOUCH_HOT_CORNER_SIZE &&
               y >= monitor.y &&
               y <= monitor.y + TOUCH_HOT_CORNER_SIZE;
    }

    _ensureUnfullscreenGesture() {
        if (this._unfullscreenGesture)
            return;
        const actions = global.stage.get_actions
            ? global.stage.get_actions() : [];
        this._unfullscreenGesture = actions.find(a => {
            const name = a.get_name ? a.get_name() : a.name;
            return name === 'Window unfullscreen top drag';
        }) || null;
        if (this._unfullscreenGesture) {
            this._unfullscreenNotifyId = this._unfullscreenGesture.connect(
                'notify::enabled', () => this._enforceUnfullscreenBlock()
            );
            this._unfullscreenGesture.enabled = this._unfullscreenShouldBeEnabled();
        }
    }

    _gnomeWantsUnfullscreenGesture() {
        const w = global.display.focus_window;
        return !!(w && w.is_fullscreen());
    }

    _unfullscreenShouldBeEnabled() {
        if (!TOUCH_KEEP_NATIVE_UNFULLSCREEN || this._pvm._panelIsHidden())
            return false;
        return this._gnomeWantsUnfullscreenGesture();
    }

    _enforceUnfullscreenBlock() {
        const g = this._unfullscreenGesture;
        if (!g || !this._touchActive)
            return;
        if (g.enabled && !this._unfullscreenShouldBeEnabled())
            g.enabled = false;
    }

    _shouldBlockPanelDrag() {
        return this._pvm._panelIsHidden() ||
               this._gestureRecognizing ||
               this._touchHoldTimeoutId !== 0;
    }

    _updateInhibitions() {
        if (!this._touchActive)
            return;

        this._ensureUnfullscreenGesture();
        if (this._unfullscreenGesture) {
            const want = this._unfullscreenShouldBeEnabled();
            if (this._unfullscreenGesture.enabled !== want)
                this._unfullscreenGesture.enabled = want;
        }

        if (this._panelDragGesture) {
            const shouldEnable = !this._shouldBlockPanelDrag();
            if (this._panelDragGesture.enabled !== shouldEnable)
                this._panelDragGesture.enabled = shouldEnable;
        }
    }

    _inhibitPanelWindowDrag() {
        if (typeof Main.panel._onWindowDragGestureRecognize === 'function') {
            this._origOnWindowDragGestureRecognize = Main.panel._onWindowDragGestureRecognize;
            const self = this;
            Main.panel._onWindowDragGestureRecognize = function() {
                if (self._shouldBlockPanelDrag())
                    return;
                return self._origOnWindowDragGestureRecognize.call(this);
            };
        }

        if (typeof Main.panel._getDraggableWindowForPosition === 'function') {
            this._origGetDraggableWindow = Main.panel._getDraggableWindowForPosition;
            const self = this;
            Main.panel._getDraggableWindowForPosition = function(stageX) {
                if (self._shouldBlockPanelDrag())
                    return null;
                return self._origGetDraggableWindow.call(this, stageX);
            };
        }

        this._panelDragGesture =
            (Main.panel.get_action && Main.panel.get_action('window-drag')) ||
            Main.panel._clickGesture ||
            null;
        if (this._panelDragGesture) {
            this._panelDragMayRecognizeId = this._panelDragGesture.connect(
                'may-recognize',
                () => !this._shouldBlockPanelDrag()
            );
        }
    }

    _handleCapturedEvent(event) {
        if (event.type() !== Clutter.EventType.TOUCH_BEGIN)
            return Clutter.EVENT_PROPAGATE;

        if (this._touchHoldTimeoutId && !this._gestureRecognizing) {
            const [x, y] = event.get_coords();
            this._handleTouchWhileShown(x, y);
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _handleTouchWhileShown(x, y) {
        if (Main.overview.visible)
            return;
        const monitor = this._monitorForTouch();
        if (!monitor)
            return;

        if (y <= monitor.y + PanelBox.height || this._inTouchZone(x, y)) {
            this._restartTouchHold();
            return;
        }

        if (Main.panel.menuManager.activeMenu)
            return;

        GLib.source_remove(this._touchHoldTimeoutId);
        this._touchHoldTimeoutId = 0;
        this._releaseTouchHold();
    }

    _triggerTouchShow(source) {
        DEBUG(`TouchManager._triggerTouchShow (${source})`);
        if (this._touchSavedIntellihideBlock === null)
            this._touchSavedIntellihideBlock = this._pvm._intellihideBlock;

        this._pvm._preventHide = true;
        this._pvm._intellihideBlock = true;

        this._pvm.show(
            this._settings.get_double('animation-time-autohide'),
            'touch-swipe'
        );
        this._restartTouchHold();
        this._updateInhibitions();
    }

    _restartTouchHold() {
        if (this._touchHoldTimeoutId)
            GLib.source_remove(this._touchHoldTimeoutId);
        this._touchHoldTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            TOUCH_HOLD_MS,
            () => {
                this._touchHoldTimeoutId = 0;
                this._releaseTouchHold();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _releaseTouchHold() {
        if (!this._touchActive)
            return;
        this._pvm._preventHide = false;
        this._pvm._intellihideBlock = this._touchSavedIntellihideBlock ?? false;
        this._touchSavedIntellihideBlock = null;
        this._updateInhibitions();

        if (Main.overview.visible)
            return;

        if (this._settings.get_boolean('enable-intellihide') &&
            !this._pvm._intellihideBlock &&
            !this._pvm._intellihide.getOverlapStatus()) {
            this._pvm._updatePreventHide();
            return;
        }

        if (Main.panel.menuManager.activeMenu) {
            this._pvm._handleMenus();
            return;
        }

        this._pvm.hide(
            this._settings.get_double('animation-time-autohide'),
            'touch-release'
        );
    }

    destroy() {
        this._destroyTouchSwipe();
        this._destroyDndHotCorner();
        this._signalsHandler.destroy();
    }
}
