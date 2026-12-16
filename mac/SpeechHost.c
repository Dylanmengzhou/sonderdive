// The packaged recognizer has the same PCM/JSONL interface as voice/asr.py.
// Resolve the interpreter and script from this helper, never from the user's cwd.
#include <Python.h>
#include <libgen.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>

static void check(PyStatus status) {
    if (PyStatus_Exception(status)) Py_ExitStatusException(status);
}

int main(int argc, char **argv) {
    char exe[PATH_MAX], resolved[PATH_MAX], home[PATH_MAX], script[PATH_MAX];
    uint32_t n = sizeof(exe);
    if (_NSGetExecutablePath(exe, &n) != 0 || !realpath(exe, resolved)) return 1;
    int len = snprintf(home, sizeof(home), "%s/../Resources/voice", dirname(resolved));
    if (len < 0 || len >= PATH_MAX) return 1;
    len = snprintf(script, sizeof(script), "%s/asr.py", home);
    if (len < 0 || len >= PATH_MAX) return 1;

    PyConfig cfg;
    PyConfig_InitIsolatedConfig(&cfg);
    cfg.parse_argv = 0;
    cfg.write_bytecode = 0;
    cfg.site_import = 0;
    check(PyConfig_SetBytesString(&cfg, &cfg.program_name, exe));
    check(PyConfig_SetBytesString(&cfg, &cfg.home, home));
    check(PyConfig_SetBytesString(&cfg, &cfg.run_filename, script));
    check(PyConfig_SetString(&cfg, &cfg.stdio_encoding, L"utf-8"));
    argv[0] = script;
    check(PyConfig_SetBytesArgv(&cfg, argc, argv));
    check(Py_InitializeFromConfig(&cfg));
    PyConfig_Clear(&cfg);
    return Py_RunMain();
}
