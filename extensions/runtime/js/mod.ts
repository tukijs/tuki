import { primordials } from 'tuki:core/primordials';
import { queryPermission, requestPermission, revokePermission } from 'tuki:runtime/ops';

const { ObjectFreeze, TypeError } = primordials;

export type PermissionDescriptor =
    | { name: 'read' | 'write' | 'ffi' | 'addons' | 'import'; path?: string }
    | { name: 'run'; command?: string }
    | { name: 'env'; variable?: string }
    | { name: 'net'; host?: string }
    | { name: 'sys'; kind?: string }
    | { name: 'worker' | 'inspector' };

export interface PermissionStatus {
    readonly state: 'granted' | 'denied' | 'prompt';
    readonly partial: boolean;
}

function operation(fn: typeof queryPermission, descriptor: PermissionDescriptor): PermissionStatus {
    if (descriptor === null || typeof descriptor !== 'object') {
        throw new TypeError('Expected a permission descriptor');
    }

    const name = descriptor.name;
    let resource: string | undefined;
    switch (name) {
        case 'read':
        case 'write':
        case 'ffi':
        case 'addons':
        case 'import':
            resource = descriptor.path;
            break;
        case 'run':
            resource = descriptor.command;
            break;
        case 'net':
            resource = descriptor.host;
            break;
        case 'env':
            resource = descriptor.variable;
            break;
        case 'sys':
            resource = descriptor.kind;
            break;
        case 'worker':
        case 'inspector':
            break;
        default:
            throw new TypeError('Unknown permission name');
    }

    if (resource !== undefined && typeof resource !== 'string') {
        throw new TypeError('Expected a permission resource string');
    }

    return ObjectFreeze(fn(name, resource));
}

export const permissions = ObjectFreeze({
    querySync(descriptor: PermissionDescriptor): PermissionStatus {
        return operation(queryPermission, descriptor);
    },
    async query(descriptor: PermissionDescriptor): Promise<PermissionStatus> {
        return operation(queryPermission, descriptor);
    },
    requestSync(descriptor: PermissionDescriptor): PermissionStatus {
        return operation(requestPermission, descriptor);
    },
    async request(descriptor: PermissionDescriptor): Promise<PermissionStatus> {
        return operation(requestPermission, descriptor);
    },
    revokeSync(descriptor: PermissionDescriptor): PermissionStatus {
        return operation(revokePermission, descriptor);
    },
    async revoke(descriptor: PermissionDescriptor): Promise<PermissionStatus> {
        return operation(revokePermission, descriptor);
    },
});

const Tuki = ObjectFreeze({ permissions });

export default Tuki;
