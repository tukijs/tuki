// Explicit imports expose the same instances as the lazy global process accessors.
import process from 'tuki:node/process-core';

export {
    argv,
    argv0,
    execArgv,
    execPath,
    env,
    platform,
    arch,
    pid,
    ppid,
    version,
    versions,
    release,
    features,
    config,
    exitCode,
    loadEnvFile,
    getBuiltinModule,
    dlopen,
    cwd,
    chdir,
    umask,
    getuid,
    geteuid,
    getgid,
    getegid,
    getgroups,
    uptime,
    getActiveResourcesInfo,
    kill,
    emitWarning,
    hrtime,
    memoryUsage,
    cpuUsage,
    resourceUsage,
    nextTick,
    exit,
    send,
    disconnect,
    connected,
    channel,
} from 'tuki:node/process-core';
export const stdin = process.stdin;
export const stdout = process.stdout;
export const stderr = process.stderr;
export default process;
