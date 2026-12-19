import { defineGlobal } from 'tuki:core/bootstrap';
import {
    AbortController,
    AbortSignal,
    CustomEvent,
    Event,
    EventTarget,
    MessageEvent,
    ProgressEvent,
} from 'tuki:events/interfaces';

defineGlobal('Event', Event);
defineGlobal('CustomEvent', CustomEvent);
defineGlobal('EventTarget', EventTarget);
defineGlobal('MessageEvent', MessageEvent);
defineGlobal('ProgressEvent', ProgressEvent);
defineGlobal('AbortController', AbortController);
defineGlobal('AbortSignal', AbortSignal);
