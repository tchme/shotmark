using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

internal static class Hotkey
{
    private const int PrintScreen = 0x2c;
    private const int KeyUp = 0x80;
    private const int AltContext = 0x20;
    private static readonly int[] ModifierKeys = { 0xa2, 0xa3, 0xa4, 0xa5, 0xa0, 0xa1, 0x5b, 0x5c };
    private static readonly KeyboardProc Callback = Filter;
    private static readonly KeyFilter Keys = new KeyFilter();
    private static Control dispatcher;

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--self-test") return SelfTest();
        if (args.Length != 2 || !Configure(args[0], args[1]))
        {
            Console.Error.WriteLine("Invalid hotkey.");
            return 2;
        }

        using (dispatcher = new Control())
        {
            var window = dispatcher.Handle;
            Keys.SyncModifiers();
            IntPtr hook = SetWindowsHookEx(13, Callback, GetModuleHandle(null), 0);
            if (hook == IntPtr.Zero)
            {
                Console.Error.WriteLine(new Win32Exception(Marshal.GetLastWin32Error()).Message);
                return 1;
            }

            try
            {
                Emit("READY");
                var reader = new Thread(ReadCommands) { IsBackground = true };
                reader.Start();
                Application.Run();
            }
            finally { UnhookWindowsHookEx(hook); }
        }
        return 0;
    }

    private static void ReadCommands()
    {
        try
        {
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                string command = line;
                dispatcher.BeginInvoke((Action)(() => RunCommand(command)));
            }
        }
        catch (IOException) { }
        catch (InvalidOperationException) { return; }
        try { dispatcher.BeginInvoke((Action)Application.ExitThread); }
        catch (InvalidOperationException) { }
    }

    private static void RunCommand(string line)
    {
        string[] words = line.Split(' ');
        if (words.Length == 3 && words[0] == "set")
        {
            Emit(Configure(words[1], words[2]) ? "SET OK" : "SET ERROR");
            return;
        }
        switch (line)
        {
            case "pause":
                Keys.Paused = true;
                Emit("PAUSED");
                break;
            case "resume":
                Keys.Paused = false;
                Keys.SyncModifiers();
                Emit("RESUMED");
                break;
            default:
                Emit("ERROR");
                break;
        }
    }

    private static bool Configure(string key, string modifiers)
    {
        int vk, mask;
        if (!int.TryParse(key, out vk) || !int.TryParse(modifiers, out mask) ||
            vk < 0x08 || vk >= 0xff || mask < 0 || mask > 15 ||
            Array.IndexOf(ModifierKeys, vk) >= 0 || vk == 0x10 || vk == 0x11 || vk == 0x12 ||
            (mask == 12 && vk == 0x53) || (mask == 8 && vk == 0x4c) || (mask == 3 && vk == 0x2e))
            return false;
        Keys.Key = vk;
        Keys.RequiredModifiers = mask;
        return true;
    }

    private static void Emit(string value)
    {
        try { Console.WriteLine(value); }
        catch (IOException) { Application.ExitThread(); }
    }

    private static IntPtr Filter(int code, IntPtr message, IntPtr data)
    {
        if (code == 0)
        {
            int vk = Marshal.ReadInt32(data);
            int flags = Marshal.ReadInt32(data, 8);
            var decision = Keys.Handle(vk, flags);
            if (decision == Decision.Trigger) dispatcher.BeginInvoke((Action)(() => Emit("HIT")));
            if (decision == Decision.Record)
            {
                int modifiers = Keys.RecordModifiers;
                dispatcher.BeginInvoke((Action)(() => Emit("RECORD " + modifiers)));
            }
            if (decision != Decision.Pass) return new IntPtr(1);
        }
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }

    private enum Decision { Pass, Suppress, Trigger, Record }

    private sealed class KeyFilter
    {
        private readonly bool[] pressed = new bool[256];
        private readonly bool[] intercepted = new bool[256];
        private int modifiers;
        internal int Key;
        internal int RequiredModifiers;
        internal int RecordModifiers;
        internal bool Paused;

        internal void SyncModifiers()
        {
            modifiers = 0;
            for (int i = 0; i < ModifierKeys.Length; i++)
                if (GetAsyncKeyState(ModifierKeys[i]) < 0) modifiers |= 1 << i;
        }

        internal Decision Handle(int vk, int flags)
        {
            if (vk < 0 || vk >= pressed.Length) return Decision.Pass;
            bool up = (flags & KeyUp) != 0;
            int modifier = Array.IndexOf(ModifierKeys, vk);
            if (modifier >= 0)
            {
                int bit = 1 << modifier;
                modifiers = up ? modifiers & ~bit : modifiers | bit;
                return Decision.Pass;
            }

            bool wasPressed = pressed[vk];
            pressed[vk] = !up;
            if (up && intercepted[vk])
            {
                intercepted[vk] = false;
                return Decision.Suppress;
            }
            if (intercepted[vk]) return Decision.Suppress;
            bool recordingPrintScreen = Paused && vk == PrintScreen;
            if ((!recordingPrintScreen && (Paused || vk != Key)) || wasPressed || (up && vk != PrintScreen))
                return Decision.Pass;

            int active = 0;
            for (int i = 0; i < ModifierKeys.Length; i += 2)
                if ((modifiers & (3 << i)) != 0) active |= 1 << (i / 2);
            if ((flags & AltContext) != 0) active |= 2;
            if (recordingPrintScreen)
            {
                RecordModifiers = active;
                intercepted[vk] = !up;
                return Decision.Record;
            }
            if (active != RequiredModifiers) return Decision.Pass;

            intercepted[vk] = !up;
            return Decision.Trigger;
        }
    }

    private static int SelfTest()
    {
        var keys = new KeyFilter { Key = PrintScreen };
        Expect(keys.Handle(PrintScreen, 0), Decision.Trigger, "Print Screen");
        Expect(keys.Handle(PrintScreen, 0), Decision.Suppress, "Held key");
        Expect(keys.Handle(PrintScreen, KeyUp), Decision.Suppress, "Paired release");
        Expect(keys.Handle(PrintScreen, KeyUp), Decision.Trigger, "Release-only keyboard");
        Expect(keys.Handle(0x5b, 0), Decision.Pass, "Windows modifier");
        Expect(keys.Handle(PrintScreen, 0), Decision.Pass, "Win+Print Screen");
        Expect(keys.Handle(0x5b, KeyUp), Decision.Pass, "Release modifier first");
        Expect(keys.Handle(PrintScreen, KeyUp), Decision.Pass, "Release passes for Win+Print Screen");
        Expect(keys.Handle(PrintScreen, AltContext), Decision.Pass, "Win32 Alt context");
        Expect(keys.Handle(PrintScreen, KeyUp | AltContext), Decision.Pass, "Alt release");
        Expect(keys.Handle(PrintScreen, 0), Decision.Trigger, "Captured before pause");
        keys.Paused = true;
        Expect(keys.Handle(PrintScreen, KeyUp), Decision.Suppress, "Old release suppressed while paused");
        Expect(keys.Handle(0x4b, 0), Decision.Pass, "Recording allows other keys");
        Expect(keys.Handle(0x4b, KeyUp), Decision.Pass, "Recording allows ordinary release");
        Expect(keys.Handle(PrintScreen, 0), Decision.Record, "Recording detects Print Screen");
        Expect(keys.Handle(PrintScreen, 0), Decision.Suppress, "Recording ignores repeats");
        Expect(keys.Handle(PrintScreen, KeyUp), Decision.Suppress, "Recording suppresses matching release");
        Expect(keys.Handle(PrintScreen, KeyUp | AltContext), Decision.Record, "Recording detects standalone release");
        if (keys.RecordModifiers != 2) throw new InvalidOperationException("Recording lost Alt.");
        keys.Paused = false;
        keys.Key = 0x4b;
        keys.RequiredModifiers = 5;
        Expect(keys.Handle(0xa3, 0), Decision.Pass, "Right Ctrl");
        Expect(keys.Handle(0xa0, 0), Decision.Pass, "Left Shift");
        Expect(keys.Handle(0x4b, 0), Decision.Trigger, "Ctrl+Shift+K");
        keys.Key = 0x75;
        Expect(keys.Handle(0x4b, KeyUp), Decision.Suppress, "Old release after rebinding");
        Expect(keys.Handle(0x75, 0), Decision.Trigger, "New binding");
        Expect(keys.Handle(0x75, KeyUp), Decision.Suppress, "New release");
        Console.WriteLine("Native hotkey state tests passed.");
        return 0;
    }

    private static void Expect(Decision actual, Decision expected, string scenario)
    {
        if (actual != expected) throw new InvalidOperationException(scenario + ": expected " + expected + ", got " + actual);
    }

    private delegate IntPtr KeyboardProc(int code, IntPtr message, IntPtr data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetWindowsHookEx(int type, KeyboardProc callback, IntPtr module, uint thread);
    [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
}
