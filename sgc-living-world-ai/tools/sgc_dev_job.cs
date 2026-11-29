using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public sealed class SgcDevJob : IDisposable
{
    [StructLayout(LayoutKind.Sequential)] struct Security {
        public int size;
        public IntPtr descriptor;
        public int inherit;
    }
    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x, y, width, height, charsX, charsY, fill, flags;
        public short show, reservedSize;
        public IntPtr reservedBytes, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)] struct Child {
        public IntPtr process, thread;
        public int pid, tid;
    }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long user, kernel, periodUser, periodKernel;
        public int faults, total, active, terminated;
    }
    [StructLayout(LayoutKind.Sequential)] struct Basic {
        public long perProcessTime, time;
        public uint flags;
        public UIntPtr minWork, maxWork;
        public uint activeLimit;
        public UIntPtr affinity;
        public uint priority, scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public Basic basic;
        public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref Limits data, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool QueryInformationJobObject(SafeFileHandle job, int kind, out Accounting data, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, ref Security security, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetHandleInformation(SafeFileHandle handle, uint mask, uint flags);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcess(string application, StringBuilder args, IntPtr processSecurity, IntPtr threadSecurity,
        bool inherit, uint flags, IntPtr environment, string cwd, ref Startup startup, out Child child);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    readonly SafeFileHandle job;
    readonly Task<string> log;
    IntPtr process;
    public int Pid { get; private set; }

    static void Check(bool success) { if (!success) throw new Win32Exception(Marshal.GetLastWin32Error()); }

    static string Quote(string arg)
    {
        return "\"" + Regex.Replace(arg, "(\\\\*)(\"|$)", m =>
            new string('\\', m.Groups[1].Length * 2) + (m.Groups[2].Length == 0 ? "" : "\\\"")) + "\"";
    }

    static string Capture(SafeFileHandle handle)
    {
        using (var input = new StreamReader(new FileStream(handle, FileAccess.Read), Encoding.UTF8))
        {
            var tail = new StringBuilder();
            var buffer = new char[4096];
            int size;
            while ((size = input.Read(buffer, 0, buffer.Length)) > 0)
            {
                tail.Append(buffer, 0, size);
                if (tail.Length > 65536) tail.Remove(0, tail.Length - 65536);
            }
            return tail.ToString();
        }
    }

    public SgcDevJob(string name, string executable, string[] args, string cwd)
    {
        job = CreateJobObject(IntPtr.Zero, name);
        int error = Marshal.GetLastWin32Error();
        if (job.IsInvalid || error == 183) {
            job.Dispose();
            throw new InvalidOperationException("The development process job is unavailable or already exists.");
        }
        SafeFileHandle read = null, write = null, inRead = null, inWrite = null;
        Child child = new Child();
        try {
            var limits = new Limits();
            limits.basic.flags = 0x2000; // Kill the job on last handle close.
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))));
            var security = new Security { size = Marshal.SizeOf(typeof(Security)), inherit = 1 };
            Check(CreatePipe(out read, out write, ref security, 0));
            Check(CreatePipe(out inRead, out inWrite, ref security, 0));
            Check(SetHandleInformation(read, 1, 0));
            Check(SetHandleInformation(inWrite, 1, 0));
            var startup = new Startup { size = Marshal.SizeOf(typeof(Startup)), flags = 0x100,
                input = inRead.DangerousGetHandle(), output = write.DangerousGetHandle(), error = write.DangerousGetHandle() };
            var command = new StringBuilder(Quote(executable) + " " + string.Join(" ", Array.ConvertAll(args, Quote)));
            Check(CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000004,
                IntPtr.Zero, cwd, ref startup, out child)); // No window and initially suspended.
            process = child.process;
            Pid = child.pid;
            Check(AssignProcessToJobObject(job, process));
            write.Dispose();
            inRead.Dispose();
            inWrite.Dispose();
            var ownedOutput = read;
            log = Task.Run(() => Capture(ownedOutput));
            read = null;
            Check(ResumeThread(child.thread) != uint.MaxValue);
        } catch {
            if (process != IntPtr.Zero) TerminateProcess(process, 125);
            Dispose();
            throw;
        } finally {
            if (child.thread != IntPtr.Zero) CloseHandle(child.thread);
            if (read != null) read.Dispose();
            if (write != null) write.Dispose();
            if (inRead != null) inRead.Dispose();
            if (inWrite != null) inWrite.Dispose();
        }
    }

    public bool Empty {
        get {
            Accounting data;
            Check(QueryInformationJobObject(job, 1, out data, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
            return data.active == 0;
        }
    }
    public int ExitCode {
        get { int code; Check(GetExitCodeProcess(process, out code)); return code; }
    }
    public string Output() { return log.Wait(3000) ? log.Result : ""; }
    public void Stop() { if (!Empty) Check(TerminateJobObject(job, 125)); }
    public void Dispose() {
        if (job != null) job.Dispose();
        if (process != IntPtr.Zero) { CloseHandle(process); process = IntPtr.Zero; }
    }
}
