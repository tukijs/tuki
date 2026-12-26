declare module 'tuki:udp/ops' {
    export type Address = [string, number, 'IPv4' | 'IPv6'];
    export type Outcome<T> = [T, null] | [undefined, [string, number | undefined, string]];
    export function udpResolve(
        host: string,
        family: number,
        port: number,
    ): Promise<Outcome<[...Address, unknown]>>;
    export function udpBind(
        host: string,
        port: number,
        family: number,
        reuseAddr: boolean,
        reusePort: boolean,
        ipv6Only: boolean,
        recvBuffer: number,
        sendBuffer: number,
    ): Promise<Outcome<[unknown, Address]>>;
    export function udpConnect(
        handle: unknown,
        host: string,
        port: number,
        family: number,
    ): Promise<Outcome<Address | undefined>>;
    export function udpReceive(
        handle: unknown,
    ): Promise<Outcome<[Uint8Array, Address] | undefined>>;
    export function udpSend(
        handle: unknown,
        bytes: Uint8Array,
        host: string,
        port: number,
        resolved?: unknown,
    ): Outcome<boolean>;
    export function udpWritable(handle: unknown): Promise<Outcome<boolean>>;
    export function udpClose(handle: unknown): void;
    export function udpRef(handle: unknown, referenced: boolean): void;
    export function udpAddress(handle: unknown, peer: boolean): Outcome<Address>;
    export function udpDisconnect(handle: unknown): Outcome<boolean>;
    export function udpOption(handle: unknown, option: string, value: number): Outcome<number>;
    export function udpMembership(
        handle: unknown,
        group: string,
        iface: string,
        source: string,
        join: boolean,
    ): Outcome<boolean>;
    export function udpInterface(handle: unknown, iface: string): Outcome<boolean>;
}
