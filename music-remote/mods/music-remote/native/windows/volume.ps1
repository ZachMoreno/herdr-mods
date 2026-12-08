# Music Remote volume helper for Windows: Core Audio through C# (Add-Type),
# in Windows PowerShell 5.1. The player's volume is its own mixer session (the
# per-app slider in Windows' Volume mixer), found by matching the session's
# process name against the GSMTC AUMID; with no such session, the default
# output device's master volume.
#
#   volume.ps1 get [aumid]               -> {"level":0.42,"scope":"player"|"system"}
#   volume.ps1 set <level> <scope> [aumid]
#
# A muted session or device reads as 0, and a level above 0 unmutes it.
# The compiled helper is cached as bin\volume-<version>.dll beside this script.

param([string]$Command, [string]$A1, [string]$A2, [string]$A3)
$ErrorActionPreference = "Stop"

$Version = 1
$source = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace MusicRemote {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  class MMDeviceEnumeratorCom {}

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
  }

  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  }

  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr notify);
    int UnregisterControlChangeNotify(IntPtr notify);
    int GetChannelCount(out uint count);
    int SetMasterVolumeLevel(float levelDB, ref Guid context);
    int SetMasterVolumeLevelScalar(float level, ref Guid context);
    int GetMasterVolumeLevel(out float levelDB);
    int GetMasterVolumeLevelScalar(out float level);
    int SetChannelVolumeLevel(uint channel, float levelDB, ref Guid context);
    int SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context);
    int GetChannelVolumeLevel(uint channel, out float levelDB);
    int GetChannelVolumeLevelScalar(uint channel, out float level);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
  }

  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionManager2 {
    int GetAudioSessionControl(IntPtr groupingParam, int flags, out IntPtr control);
    int GetSimpleAudioVolume(IntPtr groupingParam, int flags, out IntPtr volume);
    int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
  }

  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionEnumerator {
    int GetCount(out int count);
    int GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
  }

  [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl2 {
    int GetState(out int state);
    int GetDisplayName(out IntPtr name);
    int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid context);
    int GetIconPath(out IntPtr path);
    int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid context);
    int GetGroupingParam(out Guid groupingParam);
    int SetGroupingParam(ref Guid groupingParam, ref Guid context);
    int RegisterAudioSessionNotification(IntPtr notify);
    int UnregisterAudioSessionNotification(IntPtr notify);
    int GetSessionIdentifier(out IntPtr id);
    int GetSessionInstanceIdentifier(out IntPtr id);
    int GetProcessId(out uint pid);
    [PreserveSig] int IsSystemSoundsSession();
    int SetDuckingPreference([MarshalAs(UnmanagedType.Bool)] bool optOut);
  }

  [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface ISimpleAudioVolume {
    int SetMasterVolume(float level, ref Guid context);
    int GetMasterVolume(out float level);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
  }

  public static class Volume {
    const int eRender = 0, eMultimedia = 1, CLSCTX_ALL = 23;

    static IMMDevice Device() {
      IMMDeviceEnumerator devices = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
      IMMDevice device;
      Marshal.ThrowExceptionForHR(devices.GetDefaultAudioEndpoint(eRender, eMultimedia, out device));
      return device;
    }

    static object Activate(Guid iid) {
      object iface;
      Marshal.ThrowExceptionForHR(Device().Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out iface));
      return iface;
    }

    static IAudioEndpointVolume Endpoint() {
      return (IAudioEndpointVolume)Activate(typeof(IAudioEndpointVolume).GUID);
    }

    // An AUMID names the app: "Chrome", "Spotify.exe",
    // "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify". A session belongs to it
    // when its process name, without ".exe", is in the AUMID's app part.
    static bool Matches(string aumid, uint pid) {
      if (pid == 0) return false;
      string name;
      try { name = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); }
      catch (ArgumentException) { return false; }
      if (name.Length < 3) return false;
      string app = aumid.Split('!')[0].ToLowerInvariant();
      return app.Contains(name);
    }

    static List<ISimpleAudioVolume> Sessions(string aumid) {
      List<ISimpleAudioVolume> found = new List<ISimpleAudioVolume>();
      if (String.IsNullOrEmpty(aumid)) return found;
      IAudioSessionManager2 manager = (IAudioSessionManager2)Activate(typeof(IAudioSessionManager2).GUID);
      IAudioSessionEnumerator sessions;
      Marshal.ThrowExceptionForHR(manager.GetSessionEnumerator(out sessions));
      int count;
      Marshal.ThrowExceptionForHR(sessions.GetCount(out count));
      for (int i = 0; i < count; i++) {
        object session;
        if (sessions.GetSession(i, out session) != 0) continue;
        IAudioSessionControl2 control = (IAudioSessionControl2)session;
        uint pid;
        if (control.IsSystemSoundsSession() == 0) continue; // S_OK: the system sounds session
        if (control.GetProcessId(out pid) != 0) continue;
        if (Matches(aumid, pid)) found.Add((ISimpleAudioVolume)session);
      }
      return found;
    }

    // "{level},{scope}"
    public static string Get(string aumid) {
      List<ISimpleAudioVolume> own = Sessions(aumid);
      float level;
      bool muted;
      if (own.Count > 0) {
        Marshal.ThrowExceptionForHR(own[0].GetMasterVolume(out level));
        Marshal.ThrowExceptionForHR(own[0].GetMute(out muted));
        return (muted ? 0f : level).ToString("0.###", System.Globalization.CultureInfo.InvariantCulture) + ",player";
      }
      IAudioEndpointVolume endpoint = Endpoint();
      Marshal.ThrowExceptionForHR(endpoint.GetMasterVolumeLevelScalar(out level));
      Marshal.ThrowExceptionForHR(endpoint.GetMute(out muted));
      return (muted ? 0f : level).ToString("0.###", System.Globalization.CultureInfo.InvariantCulture) + ",system";
    }

    public static void Set(float level, string scope, string aumid) {
      Guid context = Guid.Empty;
      level = Math.Max(0f, Math.Min(1f, level));
      if (scope == "player") {
        List<ISimpleAudioVolume> own = Sessions(aumid);
        if (own.Count > 0) {
          foreach (ISimpleAudioVolume v in own) {
            Marshal.ThrowExceptionForHR(v.SetMasterVolume(level, ref context));
            Marshal.ThrowExceptionForHR(v.SetMute(level <= 0f, ref context));
          }
          return;
        }
      }
      IAudioEndpointVolume endpoint = Endpoint();
      Marshal.ThrowExceptionForHR(endpoint.SetMasterVolumeLevelScalar(level, ref context));
      Marshal.ThrowExceptionForHR(endpoint.SetMute(level <= 0f, ref context));
    }
  }
}
"@

$bin = Join-Path $PSScriptRoot "bin"
$dll = Join-Path $bin "volume-$Version.dll"
# Compiling takes about a second, so it happens once; a read that races the
# first compile, or finds a half-written file, compiles in memory instead.
try {
  if (-not (Test-Path $dll)) {
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    Add-Type -TypeDefinition $source -OutputAssembly $dll
  }
  Add-Type -Path $dll
} catch {
  Add-Type -TypeDefinition $source
}

switch ($Command) {
  "get" {
    $level, $scope = [MusicRemote.Volume]::Get($A1).Split(",")
    "{""level"":$level,""scope"":""$scope""}"
  }
  "set" {
    [MusicRemote.Volume]::Set([float]::Parse($A1, [Globalization.CultureInfo]::InvariantCulture), $A2, $A3)
  }
  default {
    [Console]::Error.WriteLine("usage: volume.ps1 get [aumid] | set <level> <player|system> [aumid]")
    exit 2
  }
}
