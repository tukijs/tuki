// Brands supplied by optional native extensions during bootstrap.
let cryptoKeyBrand: ((value: unknown) => boolean) | undefined;
export function registerCryptoKeyBrand(check: (value: unknown) => boolean): void {
    cryptoKeyBrand = check;
}
export function isCryptoKey(value: unknown): boolean {
    return cryptoKeyBrand !== undefined && cryptoKeyBrand(value);
}
let keyObjectBrand: ((value: unknown) => boolean) | undefined;
export function registerKeyObjectBrand(check: (value: unknown) => boolean): void {
    keyObjectBrand = check;
}
export function isKeyObject(value: unknown): boolean {
    return keyObjectBrand !== undefined && keyObjectBrand(value);
}
