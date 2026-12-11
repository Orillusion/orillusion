import { CEvent } from '../event/CEvent';
import { CEventDispatcher } from '../event/CEventDispatcher';
import { CResizeEvent } from '../event/CResizeEvent';
import { KeyEvent } from '../event/eventConst/KeyEvent';
import { PointerEvent3D } from '../event/eventConst/PointerEvent3D';
import { KeyCode } from '../event/KeyCode';
import { MouseCode } from '../event/MouseCode';
import { Vector3 } from '../math/Vector3';
import { Time } from '../util/Time';
import { TouchData } from './TouchData';

/**
 *
 * Processing input devices, such as mouse, keyboard, and touch.
 * If the current event does not occur within the View3D, it will not be dispatched
 * @group IO
 */
export class InputSystem extends CEventDispatcher {
    /**
     * coord x of canvas
     */
    public canvasX: number = 0;
    /**
     * coord y of canvas
     */
    public canvasY: number = 0;

    /**
     *  whether the mouse is down now
     */
    public isMouseDown: boolean = false;

    /**
     * reference of canvas
     */
    public canvas: HTMLCanvasElement;

    /**
     * current mouse coordinate x of Canvas
     */
    public mouseX: number = 0;

    /**
     * current mouse coordinate y of Canvas
     */
    public mouseY: number = 0;

    /**
     * the delta value when mouse wheeled
     */
    public wheelDelta: number = 0;

    /**
     * the delta value of mouse x
     */
    public mouseOffsetX: number = 0;

    /**
     * the delta value of mouse y
     */
    public mouseOffsetY: number = 0;

    /**
     * the history value of mouse x
     */
    public mouseLastX: number = 0;

    /**
     *
     * the history value of mouse y
     *
     */
    public mouseLastY: number = 0;

    private _time: number = 0;

    private _keyStatus: { [key: number]: boolean };
    private _mouseStatus: { [key: number]: boolean };
    private _isTouchStart: boolean;
    protected _keyEvent3d: KeyEvent;
    protected _pointerEvent3D: PointerEvent3D;
    protected _windowsEvent3d: CEvent;
    /** Whether pointer lock is currently active. */
    mouseLock: boolean = false;

    private _wheelHandler: ((e: WheelEvent) => void) | null = null;
    private _keyDownHandler: ((e: KeyboardEvent) => void) | null = null;
    private _keyUpHandler: ((e: KeyboardEvent) => void) | null = null;
    private _mouseLockHandler: ((e: MouseEvent) => void) | null = null;

    /**
     * init the input system
     * @param canvas the reference of canvas
     */
    public initCanvas(canvas: HTMLCanvasElement | OffscreenCanvas) {
        this.canvas = canvas as HTMLCanvasElement;
        // An OffscreenCanvas (rendering in a worker) has no events of its own: the page
        // sends them over, see `forward` and `InputSystem.forwardEvents`.
        const dom = typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement ? canvas : null;
        // temp vars to check click
        let _t = 0, _x = 0, _y = 0, _button = 0
        const handlers = this._handlers = {
            pointerdown: (ev: PointerEvent) => {
                _t = performance.now();
                _x = ev.clientX;
                _y = ev.clientY;
                _button = ev.button;

                this.mouseStart(ev);
                dom?.setPointerCapture(ev.pointerId)
            },
            pointerup: (ev: PointerEvent) => {
                this.mouseEnd(ev);
                if(ev.button === _button && performance.now() - _t < 300 && Math.abs(_x - ev.clientX) < 20 && Math.abs(_y - ev.clientY) < 20){
                    ev.button === 0 ? this.mouseClick(ev) : this.rightClick(ev);
                }
                dom?.releasePointerCapture(ev.pointerId)
            },
            pointerenter: (ev: PointerEvent) => {
                this.mouseOver(ev);
            },
            pointermove: (ev: PointerEvent) => {
                this.mouseMove(ev);
            },
            pointercancel: (ev: PointerEvent) => {
                dom?.releasePointerCapture(ev.pointerId)
                this.mouseEnd(ev);
            },
            wheel: (e: WheelEvent) => this.mouseWheel(e),
            keydown: (e: KeyboardEvent) => this.keyDown(e),
            keyup: (e: KeyboardEvent) => this.keyUp(e),
        };

        this._wheelHandler = handlers.wheel;
        this._keyDownHandler = handlers.keydown;
        this._keyUpHandler = handlers.keyup;
        if (dom) {
            dom.onpointerdown = handlers.pointerdown;
            dom.onpointerup = handlers.pointerup;
            dom.onpointerenter = handlers.pointerenter;
            dom.onpointermove = handlers.pointermove;
            dom.onpointercancel = handlers.pointercancel;
            dom.addEventListener(`wheel`, this._wheelHandler, { passive: false });
            window.addEventListener('keydown', this._keyDownHandler, true);
            window.addEventListener('keyup', this._keyUpHandler, true);

            dom.oncontextmenu = function () {
                return false;
            };

            let rect: DOMRect = dom.getBoundingClientRect();
            this.canvasX = rect.left;
            this.canvasY = rect.top;
        }

        this._keyStatus = {};
        this._mouseStatus = {};
        this._isTouchStart = false;
        this._keyEvent3d = new KeyEvent();
        this._pointerEvent3D = new PointerEvent3D();
        this._windowsEvent3d = new CEvent();
    }

    /**
     * Where the canvas is in the window now: it moves when the page scrolls or its layout
     * changes, and pointer positions are relative to it. Refreshes `canvasX` / `canvasY`
     * and returns the former. A canvas in a worker has no place of its own: the positions
     * forwarded to it are relative already.
     */
    private _canvasLeft(): number {
        const dom: any = this.canvas;
        if (dom && typeof dom.getBoundingClientRect === 'function') {
            const rect = dom.getBoundingClientRect();
            this.canvasX = rect.left;
            this.canvasY = rect.top;
        }
        return this.canvasX;
    }

    private _handlers: { [type: string]: (event: any) => void } = {};

    /** The event types {@link forward} takes. */
    public static readonly FORWARDED = ['pointerdown', 'pointerup', 'pointerenter', 'pointermove', 'pointercancel', 'wheel', 'keydown', 'keyup'];

    /**
     * Feed an input event that was captured elsewhere, as the fields of the DOM event.
     * This is how an engine that renders to an OffscreenCanvas in a worker gets its input:
     * the page listens and posts the events, the worker passes them here.
     * @param type one of {@link InputSystem.FORWARDED}
     * @param event `clientX` / `clientY` relative to the canvas, plus what the DOM event of that type carries
     */
    public forward(type: string, event: { [field: string]: any }): void {
        this._handlers[type]?.({ ...event, preventDefault() { }, stopPropagation() { } });
    }

    /**
     * On the page: listen to `canvas` (and to the keyboard) and hand every event to `post`
     * as `{ type, event }`, ready for {@link forward} on the other side.
     * @returns a function that removes the listeners
     */
    public static forwardEvents(canvas: HTMLCanvasElement, post: (message: { type: string; event: { [field: string]: any } }) => void): () => void {
        const pointer = (e: PointerEvent | WheelEvent) => {
            const rect = canvas.getBoundingClientRect();
            const event: { [field: string]: any } = {
                clientX: e.clientX - rect.left, clientY: e.clientY - rect.top, movementX: e.movementX, movementY: e.movementY,
                button: e.button, buttons: e.buttons, pointerId: (e as PointerEvent).pointerId, pointerType: (e as PointerEvent).pointerType,
                altKey: e.altKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, metaKey: e.metaKey,
            };
            if (e.type === 'wheel') {
                const w = e as WheelEvent;
                event.deltaX = w.deltaX; event.deltaY = w.deltaY; event.deltaZ = w.deltaZ; event.deltaMode = w.deltaMode;
                event.wheelDelta = (w as any).wheelDelta;
                e.preventDefault();
            } else if (e.type === 'pointerdown') canvas.setPointerCapture((e as PointerEvent).pointerId);
            else if (e.type === 'pointerup' || e.type === 'pointercancel') canvas.releasePointerCapture((e as PointerEvent).pointerId);
            post({ type: e.type, event });
        };
        const typing = (e: KeyboardEvent) => {
            const target: any = e.target;
            return !!target?.tagName && (target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
                || (target.tagName === 'INPUT' && !/^(button|checkbox|radio|range|color|file|image|reset|submit)$/i.test(target.type)));
        };
        const down = new Set<number>();
        const key = (e: KeyboardEvent) => {
            // Text typed into a field of the page stays there; a key that went down in the scene is still released.
            if (e.type === 'keydown') { if (typing(e)) return; down.add(e.keyCode); }
            else if (!down.delete(e.keyCode) && typing(e)) return;
            send(e);
        };
        const send = (e: KeyboardEvent) => post({ type: e.type, event: { keyCode: e.keyCode, key: e.key, code: e.code, altKey: e.altKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, metaKey: e.metaKey } });
        const pointerTypes = ['pointerdown', 'pointerup', 'pointerenter', 'pointermove', 'pointercancel'];
        for (const type of pointerTypes) canvas.addEventListener(type, pointer as EventListener);
        canvas.addEventListener('wheel', pointer as EventListener, { passive: false });
        window.addEventListener('keydown', key, true);
        window.addEventListener('keyup', key, true);
        return () => {
            for (const type of pointerTypes) canvas.removeEventListener(type, pointer as EventListener);
            canvas.removeEventListener('wheel', pointer as EventListener);
            window.removeEventListener('keydown', key, true);
            window.removeEventListener('keyup', key, true);
        };
    }

    /**
     * Detach every listener this InputSystem installed (window keyboard
     * listeners + canvas pointer/wheel handlers). Idempotent. Called by
     * `Engine3D.dispose()` — without it, every disposed engine leaks a
     * pair of window-level keydown/keyup listeners that still reference
     * the engine's scene graph.
     */
    public dispose() {
        const dom = typeof HTMLCanvasElement !== 'undefined' && this.canvas instanceof HTMLCanvasElement;
        if (this._keyDownHandler) {
            if (dom) window.removeEventListener('keydown', this._keyDownHandler, true);
            this._keyDownHandler = null;
        }
        if (this._keyUpHandler) {
            if (dom) window.removeEventListener('keyup', this._keyUpHandler, true);
            this._keyUpHandler = null;
        }
        if (this._mouseLockHandler) {
            document.removeEventListener('mousemove', this._mouseLockHandler, false);
            this._mouseLockHandler = null;
        }
        this._handlers = {};
        if (dom) {
            if (this._wheelHandler) this.canvas.removeEventListener('wheel', this._wheelHandler);
            this.canvas.onpointerdown = null;
            this.canvas.onpointerup = null;
            this.canvas.onpointerenter = null;
            this.canvas.onpointermove = null;
            this.canvas.onpointercancel = null;
            this.canvas.oncontextmenu = null;
        }
        this._wheelHandler = null;
        this.canvas = null;
    }

    /** Request pointer lock on the canvas and start tracking locked mouse movement. */
    public useMouseLock() {
        if (this.mouseLock) return;
        this.canvas.requestPointerLock();
        this.mouseLock = true;
        // Save the bound handler so releaseMouseLock can actually remove it.
        // A fresh arrow in addEventListener/removeEventListener produces two
        // distinct function identities, so removeEventListener would no-op
        // and the InputSystem would leak via document's listener list.
        this._mouseLockHandler = (e) => this.onMouseLockMove(e);
        document.addEventListener("mousemove", this._mouseLockHandler, false);
    }

    /** Exit pointer lock and stop tracking locked mouse movement. */
    public releaseMouseLock() {
        this.mouseLock = false;
        document.exitPointerLock();
        if (this._mouseLockHandler) {
            document.removeEventListener("mousemove", this._mouseLockHandler, false);
            this._mouseLockHandler = null;
        }
    }

    public onMouseLockMove(e: MouseEvent) {
        // console.log(e.movementX, e.movementY);
        this.mouseLastX = this.mouseX;
        this.mouseLastY = this.mouseY;

        this.mouseX = e.clientX - this._canvasLeft(); /*- Input.canvas.x + Input.canvas.offsetX*/
        this.mouseY = e.clientY - this.canvasY; /*- Input.canvas.y + Input.canvas.offsetY*/

        this.mouseOffsetX = e.movementX;
        this.mouseOffsetY = e.movementY;

        this._pointerEvent3D.reset();
        this._pointerEvent3D.type = PointerEvent3D.POINTER_MOVE;
        this._pointerEvent3D.ctrlKey = e.ctrlKey;
        this._pointerEvent3D.altKey = e.altKey;
        this._pointerEvent3D.shiftKey = e.shiftKey;
        this._pointerEvent3D.mouseX = this.mouseX;
        this._pointerEvent3D.mouseY = this.mouseY;

        this._pointerEvent3D.movementX = e.movementX;
        this._pointerEvent3D.movementY = e.movementY;
        this.dispatchEvent(this._pointerEvent3D);
    }

    private onPinch(x1: number, y1: number, x2: number, y2: number) {
        this._oldPosition1 = new Vector3(x1, y1);
        this._oldPosition2 = new Vector3(x2, y2);
    }

    private onSwipe(x: number, y: number) {
        this.mouseX = x;
        this.mouseY = y;

        this._oldPosition1 = null;
        this._oldPosition2 = null;

        this._time = new Date().getTime();
    }

    private _oldPosition1: Vector3 = null;
    private _oldPosition2: Vector3 = null;

    private GetTargetTouches(targetTouches: TouchList): Array<TouchData> {
        var array: Array<TouchData> = new Array<TouchData>();
        for (var i = 0; i < targetTouches.length; i++) {
            var touchData = new TouchData(targetTouches[i]);
            array.push(touchData);
        }
        return array;
    }

    private rightClick(e: MouseEvent) {
        this._pointerEvent3D.reset();
        this._pointerEvent3D.mouseCode = e.button;
        this._pointerEvent3D.mouseX = e.clientX - this._canvasLeft();
        this._pointerEvent3D.mouseY = e.clientY - this.canvasY;
        // this._pointerEvent3D.target = this;
        this._pointerEvent3D.type = PointerEvent3D.POINTER_RIGHT_CLICK;

        this._pointerEvent3D.ctrlKey = e.ctrlKey;
        this._pointerEvent3D.altKey = e.altKey;
        this._pointerEvent3D.shiftKey = e.shiftKey;
        this.dispatchEvent(this._pointerEvent3D);
    }

    private mouseClick(e: MouseEvent) {
        this._pointerEvent3D.reset();
        this._pointerEvent3D.mouseCode = e.button;
        this._pointerEvent3D.mouseX = e.clientX - this._canvasLeft();
        this._pointerEvent3D.mouseY = e.clientY - this.canvasY;
        this._pointerEvent3D.type = PointerEvent3D.POINTER_CLICK;
        this._pointerEvent3D.ctrlKey = e.ctrlKey;
        this._pointerEvent3D.metaKey = e.metaKey;
        this._pointerEvent3D.altKey = e.altKey;
        this._pointerEvent3D.shiftKey = e.shiftKey;

        this.dispatchEvent(this._pointerEvent3D);
    }

    private _downTime = 0;
    private mouseEnd(e: PointerEvent) {

        this.isMouseDown = false;

        this.mouseLastX = this.mouseX;
        this.mouseLastY = this.mouseY;

        this.mouseX = e.clientX - this._canvasLeft(); /*- Input.canvas.x + Input.canvas.offsetX*/
        this.mouseY = e.clientY - this.canvasY; /*- Input.canvas.y + Input.canvas.offsetY*/

        this.mouseOffsetX = this.mouseX - this.mouseLastX;
        this.mouseOffsetY = this.mouseY - this.mouseLastY;
        this._pointerEvent3D.reset();
        this._pointerEvent3D.mouseCode = e.button;

        this._mouseStatus[this._pointerEvent3D.mouseCode] = false;
        this._pointerEvent3D.type = PointerEvent3D.POINTER_UP;
        this._pointerEvent3D.ctrlKey = e.ctrlKey;
        this._pointerEvent3D.metaKey = e.metaKey;
        this._pointerEvent3D.altKey = e.altKey;
        this._pointerEvent3D.shiftKey = e.shiftKey;
        this._pointerEvent3D.pointerId = e.pointerId;
        this._pointerEvent3D.pointerType = e.pointerType;
        this._pointerEvent3D.isPrimary = e.isPrimary;
        this._pointerEvent3D.pressure = e.pressure;
        this._pointerEvent3D.mouseX = this.mouseX;
        this._pointerEvent3D.mouseY = this.mouseY;

        this.dispatchEvent(this._pointerEvent3D);
    }

    private mouseStart(e: PointerEvent | MouseEvent) {

        this.isMouseDown = true;

        this.mouseLastX = this.mouseX;
        this.mouseLastY = this.mouseY;

        this.mouseX = e.clientX - this._canvasLeft(); /*- Input.canvas.x + Input.canvas.offsetX*/
        this.mouseY = e.clientY - this.canvasY; /*- Input.canvas.y + Input.canvas.offsetY*/

        this.mouseOffsetX = this.mouseX - this.mouseLastX;
        this.mouseOffsetY = this.mouseY - this.mouseLastY;

        this._pointerEvent3D.reset();
        this._pointerEvent3D.mouseCode = e.button;
        this._pointerEvent3D.ctrlKey = e.ctrlKey;
        this._pointerEvent3D.metaKey = e.metaKey;
        this._pointerEvent3D.altKey = e.altKey;
        this._pointerEvent3D.shiftKey = e.shiftKey;
        this._pointerEvent3D.pointerId = e[`pointerId`] ? e[`pointerId`] : 0;
        this._pointerEvent3D.pointerType = e[`pointerType`] ? e[`pointerType`] : 0;
        this._pointerEvent3D.isPrimary = e[`isPrimary`] ? e[`isPrimary`] : 0;
        this._pointerEvent3D.pressure = e[`pressure`] ? e[`pressure`] : 0;
        this._pointerEvent3D.mouseX = this.mouseX;
        this._pointerEvent3D.mouseY = this.mouseY;
        // if (!this._mouseStatus[this._touchEvent3d.mouseCode]) {
        //     this._mouseStatus[this._touchEvent3d.mouseCode] = true;
        this._pointerEvent3D.type = PointerEvent3D.POINTER_DOWN;
        this.dispatchEvent(this._pointerEvent3D);
        // }
    }

    private mouseMove(e: PointerEvent) {
        this.mouseLastX = this.mouseX;
        this.mouseLastY = this.mouseY;

        this.mouseX = e.clientX - this._canvasLeft(); /*- Input.canvas.x + Input.canvas.offsetX*/
        this.mouseY = e.clientY - this.canvasY; /*- Input.canvas.y + Input.canvas.offsetY*/

        this.mouseOffsetX = this.mouseX - this.mouseLastX;
        this.mouseOffsetY = this.mouseY - this.mouseLastY;

        this._pointerEvent3D.reset();
        this._pointerEvent3D.type = PointerEvent3D.POINTER_MOVE;
        this._pointerEvent3D.ctrlKey = e.ctrlKey;
        this._pointerEvent3D.metaKey = e.metaKey;
        this._pointerEvent3D.altKey = e.altKey;
        this._pointerEvent3D.shiftKey = e.shiftKey;
        this._pointerEvent3D.pointerId = e.pointerId;
        this._pointerEvent3D.pointerType = e.pointerType;
        this._pointerEvent3D.isPrimary = e.isPrimary;
        this._pointerEvent3D.pressure = e.pressure;
        this._pointerEvent3D.mouseX = this.mouseX;
        this._pointerEvent3D.mouseY = this.mouseY;

        this._pointerEvent3D.movementX = e.movementX;
        this._pointerEvent3D.movementY = e.movementY;
        this.dispatchEvent(this._pointerEvent3D);
    }

    private mouseOver(e: PointerEvent) {

        this.isMouseDown = false;

        this.mouseLastX = this.mouseX;
        this.mouseLastY = this.mouseY;

        this.mouseX = e.clientX - this._canvasLeft(); /*- Input.canvas.x + Input.canvas.offsetX*/
        this.mouseY = e.clientY - this.canvasY; /*- Input.canvas.y + Input.canvas.offsetY*/

        this.mouseOffsetX = this.mouseX - this.mouseLastX;
        this.mouseOffsetY = this.mouseY - this.mouseLastY;

        this._pointerEvent3D.reset();
        this._pointerEvent3D.type = PointerEvent3D.POINTER_OVER;
        this._pointerEvent3D.ctrlKey = e.ctrlKey;
        this._pointerEvent3D.metaKey = e.metaKey;
        this._pointerEvent3D.altKey = e.altKey;
        this._pointerEvent3D.shiftKey = e.shiftKey;
        this._pointerEvent3D.pointerId = e.pointerId;
        this._pointerEvent3D.pointerType = e.pointerType;
        this._pointerEvent3D.isPrimary = e.isPrimary;
        this._pointerEvent3D.pressure = e.pressure;
        this._pointerEvent3D.mouseX = this.mouseX;
        this._pointerEvent3D.mouseY = this.mouseY;
        this.dispatchEvent(this._pointerEvent3D);
    }

    private mouseWheel(e: WheelEvent) {
        //            e.stopImmediatePropagation();
        e.preventDefault();

        this.mouseLastX = this.mouseX;
        this.mouseLastY = this.mouseY;

        this.mouseX = e.clientX - this._canvasLeft(); /*- Input.canvas.x + Input.canvas.offsetX*/
        this.mouseY = e.clientY - this.canvasY; /*- Input.canvas.y + Input.canvas.offsetY*/

        this.mouseOffsetX = this.mouseX - this.mouseLastX;
        this.mouseOffsetY = this.mouseY - this.mouseLastY;

        if (`wheelDelta` in e) {
            this._pointerEvent3D.delay = e[`wheelDelta`] as number;
            this.wheelDelta = e[`wheelDelta`] as number;
        } else if (`delta` in e) {
            this.wheelDelta = e[`delta`] as number;
        }

        this._pointerEvent3D.reset();
        this._pointerEvent3D.type = PointerEvent3D.POINTER_WHEEL;
        this._pointerEvent3D.ctrlKey = e.ctrlKey;
        this._pointerEvent3D.metaKey = e.metaKey;
        this._pointerEvent3D.altKey = e.altKey;
        this._pointerEvent3D.shiftKey = e.shiftKey;
        this._pointerEvent3D.mouseX = this.mouseX;
        this._pointerEvent3D.mouseY = this.mouseY;
        this._pointerEvent3D.deltaX = e.deltaX;
        this._pointerEvent3D.deltaY = e.deltaY;
        this._pointerEvent3D.deltaZ = e.deltaZ;
        this.dispatchEvent(this._pointerEvent3D);
    }

    /** A key typed into a text field of the page is text, not a command for the scene. */
    private _typing(e: KeyboardEvent): boolean {
        const target: any = e.target;
        if (!target || !target.tagName) return false;
        return target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
            || (target.tagName === 'INPUT' && !/^(button|checkbox|radio|range|color|file|image|reset|submit)$/i.test(target.type));
    }

    private keyDown(e: KeyboardEvent) {
        if (this._typing(e)) return;
        this._keyEvent3d.reset();
        this._keyEvent3d.keyCode = e.keyCode;
        this._keyEvent3d.ctrlKey = e.ctrlKey;
        this._keyEvent3d.altKey = e.altKey;
        this._keyEvent3d.shiftKey = e.shiftKey;

        if (!this._keyStatus[e.keyCode]) {
            this._keyStatus[e.keyCode] = true;
            this._keyEvent3d.type = KeyEvent.KEY_DOWN;
            this.dispatchEvent(this._keyEvent3d);
        }
    }

    private keyUp(e: KeyboardEvent) {
        // A key that went down in the scene and comes up in a text field is still released.
        if (this._typing(e) && !this._keyStatus[e.keyCode]) return;
        this._keyEvent3d.reset();
        this._keyEvent3d.keyCode = e.keyCode;
        this._keyStatus[e.keyCode] = false;
        this._keyEvent3d.type = KeyEvent.KEY_UP;
        this.dispatchEvent(this._keyEvent3d);
    }


    private GetSlideAngle(dx: number, dy: number) {
        return (Math.atan2(dy, dx) * 180) / Math.PI;
    }

    /**
     *
     * @param  startX {Number} 
     * @param  startY {Number} 
     * @param  endX   {Number} 
     * @param  endY   {Number} 
     * @returns result {number} 1: up, 2: down, 3: left, 4: right, 0: not move
     */
    public GetSlideDirection(startX: number, startY: number, endX: number, endY: number): number {
        var dy = startY - endY;
        var dx = endX - startX;
        var result = 0;

        if (Math.abs(dx) < 2 && Math.abs(dy) < 2) {
            return result;
        }

        var angle = this.GetSlideAngle(dx, dy);
        if (angle >= -45 && angle < 45) {
            result = 4;
        } else if (angle >= 45 && angle < 135) {
            result = 1;
        } else if (angle >= -135 && angle < -45) {
            result = 2;
        } else if ((angle >= 135 && angle <= 180) || (angle >= -180 && angle < -135)) {
            result = 3;
        }

        return result;
    }
}
