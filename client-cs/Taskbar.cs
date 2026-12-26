using System.Runtime.InteropServices;

namespace Fume;

// The progress bar behind the window's taskbar icon.
public static class Taskbar
{
    // The vtable order matters: the unused slots stay as placeholders.
    [ComImport, Guid("ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ITaskbarList3
    {
        void HrInit();
        void AddTab(IntPtr hwnd);
        void DeleteTab(IntPtr hwnd);
        void ActivateTab(IntPtr hwnd);
        void SetActiveAlt(IntPtr hwnd);
        void MarkFullscreenWindow(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] bool fullscreen);
        void SetProgressValue(IntPtr hwnd, ulong completed, ulong total);
        void SetProgressState(IntPtr hwnd, int state);
    }

    [ComImport, Guid("56fdf344-fd6d-11d0-958a-006097c9a090")]
    class TaskbarList { }

    const int NoProgress = 0, Normal = 2;
    static ITaskbarList3? list;

    // value: 0..1, or below 0 for no bar. UI thread only.
    public static void Progress(IntPtr hwnd, double value)
    {
        try
        {
            if (list == null) { list = (ITaskbarList3)new TaskbarList(); list.HrInit(); }
            list.SetProgressState(hwnd, value < 0 ? NoProgress : Normal);
            if (value >= 0) list.SetProgressValue(hwnd, (ulong)(value * 1000), 1000);
        }
        catch (COMException) { } // no taskbar: Explorer is restarting or not running
    }
}
