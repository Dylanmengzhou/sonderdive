// Test event classification with fixtures only. No system input is sent.
#include <assert.h>
#include <stdio.h>
#include "interrupt.c"

int main(void) {
    marker = 0x821a1132;
    MSLLHOOKSTRUCT pointer = {0};
    KBDLLHOOKSTRUCT key = {0};
    key.vkCode = 'A';
    assert(mouse_signal(WM_MOUSEMOVE, &pointer) == NONE);
    assert(mouse_signal(WM_LBUTTONUP, &pointer) == NONE);
    assert(mouse_signal(WM_LBUTTONDOWN, &pointer) == BUTTON);
    assert(mouse_signal(WM_MOUSEWHEEL, &pointer) == NONE);
    pointer.mouseData = 120 << 16;
    assert(mouse_signal(WM_MOUSEHWHEEL, &pointer) == WHEEL);
    assert(key_signal(WM_KEYDOWN, &key) == KEY);
    assert(key_signal(WM_KEYUP, &key) == NONE);
    key.vkCode = VK_LCONTROL;
    assert(key_signal(WM_KEYDOWN, &key) == NONE);
    key.vkCode = VK_ESCAPE;
    assert(key_signal(WM_KEYDOWN, &key) == STOP);
    key.dwExtraInfo = pointer.dwExtraInfo = marker;
    assert(key_signal(WM_KEYDOWN, &key) == NONE);
    assert(mouse_signal(WM_LBUTTONDOWN, &pointer) == NONE);
    assert(mouse_signal(WM_MOUSEWHEEL, &pointer) == NONE);
    key.dwExtraInfo = pointer.dwExtraInfo = 0;
    key.flags = LLKHF_INJECTED;
    pointer.flags = LLMHF_INJECTED;
    assert(key_signal(WM_KEYDOWN, &key) == STOP);
    key.vkCode = 'A';
    assert(key_signal(WM_KEYDOWN, &key) == NONE);
    assert(mouse_signal(WM_LBUTTONDOWN, &pointer) == NONE);
    pointer.dwExtraInfo = 0xff515780;
    assert(mouse_signal(WM_LBUTTONDOWN, &pointer) == BUTTON);
    puts("Manual input, Esc, own events, synthetic events and touch passed");
    return 0;
}
