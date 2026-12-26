import type { PermissionStatus } from './mod';

export function queryPermission(name: string, resource?: string): PermissionStatus;
export function requestPermission(name: string, resource?: string): PermissionStatus;
export function revokePermission(name: string, resource?: string): PermissionStatus;
