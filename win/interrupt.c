// Only deliver a control signal. Do not retain keys, coordinates or text.
// The low-level callbacks run on the dedicated message thread, outside the
// Python interpreter. Never wait on the application or suppress system input.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

enum signal { NONE, TOGGLE, STOP, KEY, BUTTON, WHEEL };
static HHOOK keyboard, mouse;
static ULONG_PTR marker;
static int pending;
static HWND panel;

static int key_signal(UINT message, const KBDLLHOOKSTRUCT *e) {
    if (message != WM_KEYDOWN && message != WM_SYSKEYDOWN) return NONE;
    if (e->dwExtraInfo == marker) return NONE;
    // Also accept Esc from an accessibility keyboard or remote operator.
    if (e->vkCode == VK_ESCAPE) return STOP;
    if (e->flags & LLKHF_INJECTED) return NONE;
    switch (e->vkCode) {
    case VK_SHIFT: case VK_LSHIFT: case VK_RSHIFT:
    case VK_CONTROL: case VK_LCONTROL: case VK_RCONTROL:
    case VK_MENU: case VK_LMENU: case VK_RMENU:
    case VK_LWIN: case VK_RWIN: case VK_PROCESSKEY: case VK_PACKET:
        return NONE;
    case VK_SPACE:
        if (GetAsyncKeyState(VK_CONTROL) & GetAsyncKeyState(VK_MENU) & 0x8000)
            return NONE; // Ctrl+Alt+Space is handled by WM_HOTKEY.
        break;
    }
    return KEY;
}

static int mouse_signal(UINT message, const MSLLHOOKSTRUCT *e) {
    if (e->dwExtraInfo == marker) return NONE;
    // Keep Windows' touch/pen-promoted clicks as manual input.
    if ((e->flags & LLMHF_INJECTED) &&
        (e->dwExtraInfo & 0xffffff00) != 0xff515700) return NONE;
    switch (message) {
    case WM_LBUTTONDOWN: case WM_RBUTTONDOWN:
    case WM_MBUTTONDOWN: case WM_XBUTTONDOWN:
        return BUTTON;
    case WM_MOUSEWHEEL: case WM_MOUSEHWHEEL:
        return HIWORD(e->mouseData) ? WHEEL : NONE;
    default:
        return NONE;
    }
}

static LRESULT CALLBACK on_key(int code, WPARAM msg, LPARAM ptr) {
    if (code == HC_ACTION) {
        int action = key_signal((UINT)msg, (const KBDLLHOOKSTRUCT *)ptr);
        if (action && pending != STOP) pending = action;
    }
    return CallNextHookEx(NULL, code, msg, ptr);
}

static LRESULT CALLBACK on_mouse(int code, WPARAM msg, LPARAM ptr) {
    if (code == HC_ACTION && !pending) {
        const MSLLHOOKSTRUCT *e = (const MSLLHOOKSTRUCT *)ptr;
        int action = mouse_signal((UINT)msg, e);
        RECT bounds;
        if (action && !(panel && IsWindowVisible(panel) &&
                        GetWindowRect(panel, &bounds) && PtInRect(&bounds, e->pt)))
            pending = action;
    }
    return CallNextHookEx(NULL, code, msg, ptr);
}

__declspec(dllexport) void detach_controls(void) {
    if (keyboard) UnhookWindowsHookEx(keyboard);
    if (mouse) UnhookWindowsHookEx(mouse);
    keyboard = mouse = NULL;
    pending = NONE;
}

// Called from just one thread for the lifetime of the helper. Wake immediately
// for input and periodically return to check the current recording state.
__declspec(dllexport) int next_control(BOOL recording, ULONG_PTR own, HWND overlay) {
    if (recording && !keyboard) {
        marker = own;
        panel = overlay;
        HMODULE module;
        if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                                GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                (LPCWSTR)&on_key, &module)) return -1;
        keyboard = SetWindowsHookExW(WH_KEYBOARD_LL, on_key, module, 0);
        mouse = SetWindowsHookExW(WH_MOUSE_LL, on_mouse, module, 0);
        if (!keyboard || !mouse) {
            detach_controls();
            return -1;
        }
    } else if (!recording && keyboard) {
        detach_controls();
    }
    DWORD result = MsgWaitForMultipleObjectsEx(0, NULL, 20, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
    if (result == WAIT_FAILED) return -1;
    MSG msg;
    while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_HOTKEY && msg.wParam == 1) {
            if (pending != STOP) pending = TOGGLE;
        } else {
            DispatchMessageW(&msg);
        }
    }
    int action = pending;
    pending = NONE;
    return action;
}
