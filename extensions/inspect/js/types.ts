import { primordials } from 'tuki:core/primordials';
import { isCryptoKey as cryptoKeyBrand, isKeyObject as keyObjectBrand } from 'tuki:inspect/brands';
import { utilTypeBrand } from 'tuki:inspect/ops';
const {
    ArrayBufferIsView,
    ArrayBufferByteLength,
    SharedArrayBufferByteLength,
    DataViewBuffer,
    TypedArrayTag,
    DatePrototypeGetTime,
    MapPrototypeGetSize,
    SetPrototypeGetSize,
    WeakMapPrototypeHas,
    WeakSetPrototypeHas,
    RegExpSource,
    BooleanPrototypeValueOf,
    NumberPrototypeValueOf,
    StringPrototypeValueOf,
    BigIntPrototypeValueOf,
    SymbolPrototypeValueOf,
} = primordials;
function isError(value: unknown): boolean {
    return utilTypeBrand(value, 'isNativeError');
}
function brand(check: Function | undefined, value: unknown): boolean {
    if (check === undefined) return false;
    try {
        check(value);
        return true;
    } catch {
        return false;
    }
}

function typedArray(name: string) {
    return (value: unknown) => TypedArrayTag(value) === name;
}

// A failed brand check throws, which is slow. Views and primitives are never buffers.
function cannotBeArrayBuffer(value: unknown): boolean {
    return (
        value === null ||
        (typeof value !== 'object' && typeof value !== 'function') ||
        ArrayBufferIsView(value)
    );
}

function arrayBufferBrand(value: unknown): boolean {
    return !cannotBeArrayBuffer(value) && brand(ArrayBufferByteLength, value);
}

function sharedArrayBufferBrand(value: unknown): boolean {
    return !cannotBeArrayBuffer(value) && brand(SharedArrayBufferByteLength, value);
}

function typedArrayBrand(value: unknown): boolean {
    return TypedArrayTag(value) !== undefined;
}

// Use intrinsic brand operations, or native LibJS class checks. Neither invokes user getters.
export const types = {
    isAnyArrayBuffer: (value: unknown) => arrayBufferBrand(value) || sharedArrayBufferBrand(value),
    isArrayBuffer: arrayBufferBrand,
    isArrayBufferView: ArrayBufferIsView,
    isSharedArrayBuffer: sharedArrayBufferBrand,
    isTypedArray: typedArrayBrand,
    isDataView: (value: unknown) => brand(DataViewBuffer, value),
    isDate: (value: unknown) => brand(DatePrototypeGetTime, value),
    isMap: (value: unknown) => brand(MapPrototypeGetSize, value),
    isSet: (value: unknown) => brand(SetPrototypeGetSize, value),
    isWeakMap: (value: unknown) => brand((object) => WeakMapPrototypeHas(object, types), value),
    isWeakSet: (value: unknown) => brand((object) => WeakSetPrototypeHas(object, types), value),
    isRegExp: (value: unknown) => brand(RegExpSource, value),
    isBooleanObject: (value: unknown) =>
        typeof value === 'object' && value !== null && brand(BooleanPrototypeValueOf, value),
    isNumberObject: (value: unknown) =>
        typeof value === 'object' && value !== null && brand(NumberPrototypeValueOf, value),
    isStringObject: (value: unknown) =>
        typeof value === 'object' && value !== null && brand(StringPrototypeValueOf, value),
    isBigIntObject: (value: unknown) =>
        typeof value === 'object' && value !== null && brand(BigIntPrototypeValueOf, value),
    isSymbolObject: (value: unknown) =>
        typeof value === 'object' && value !== null && brand(SymbolPrototypeValueOf, value),
    isBoxedPrimitive(value: unknown) {
        return (
            types.isBooleanObject(value) ||
            types.isNumberObject(value) ||
            types.isStringObject(value) ||
            types.isBigIntObject(value) ||
            types.isSymbolObject(value)
        );
    },
    isNativeError: isError,
    // Tuki has no V8 External value type.
    isExternal: (_value: unknown) => false,
    isKeyObject: keyObjectBrand,
    isCryptoKey: cryptoKeyBrand,
    isArgumentsObject: (value: unknown) => utilTypeBrand(value, 'isArgumentsObject'),
    isAsyncFunction: (value: unknown) => utilTypeBrand(value, 'isAsyncFunction'),
    isGeneratorFunction: (value: unknown) => utilTypeBrand(value, 'isGeneratorFunction'),
    isGeneratorObject: (value: unknown) => utilTypeBrand(value, 'isGeneratorObject'),
    isMapIterator: (value: unknown) => utilTypeBrand(value, 'isMapIterator'),
    isSetIterator: (value: unknown) => utilTypeBrand(value, 'isSetIterator'),
    isModuleNamespaceObject: (value: unknown) => utilTypeBrand(value, 'isModuleNamespaceObject'),
    isPromise: (value: unknown) => utilTypeBrand(value, 'isPromise'),
    isProxy: (value: unknown) => utilTypeBrand(value, 'isProxy'),
    isInt8Array: typedArray('Int8Array'),
    isUint8Array: typedArray('Uint8Array'),
    isUint8ClampedArray: typedArray('Uint8ClampedArray'),
    isInt16Array: typedArray('Int16Array'),
    isUint16Array: typedArray('Uint16Array'),
    isInt32Array: typedArray('Int32Array'),
    isUint32Array: typedArray('Uint32Array'),
    isFloat16Array: typedArray('Float16Array'),
    isFloat32Array: typedArray('Float32Array'),
    isFloat64Array: typedArray('Float64Array'),
    isBigInt64Array: typedArray('BigInt64Array'),
    isBigUint64Array: typedArray('BigUint64Array'),
};

export const {
    isAnyArrayBuffer,
    isArrayBuffer,
    isArrayBufferView,
    isSharedArrayBuffer,
    isTypedArray,
    isDataView,
    isDate,
    isMap,
    isSet,
    isWeakMap,
    isWeakSet,
    isRegExp,
    isBooleanObject,
    isNumberObject,
    isStringObject,
    isBigIntObject,
    isSymbolObject,
    isBoxedPrimitive,
    isNativeError,
    isInt8Array,
    isUint8Array,
    isUint8ClampedArray,
    isInt16Array,
    isUint16Array,
    isInt32Array,
    isUint32Array,
    isFloat16Array,
    isFloat32Array,
    isFloat64Array,
    isBigInt64Array,
    isBigUint64Array,
    isExternal,
    isKeyObject,
    isCryptoKey,
    isArgumentsObject,
    isAsyncFunction,
    isGeneratorFunction,
    isGeneratorObject,
    isMapIterator,
    isSetIterator,
    isModuleNamespaceObject,
    isPromise,
    isProxy,
} = types;
export default types;
