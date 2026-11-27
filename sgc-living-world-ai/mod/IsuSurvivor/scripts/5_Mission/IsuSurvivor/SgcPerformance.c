class SgcPerformanceSettings
{
	int Version = 1;
	int FrameSampleSeconds;
	bool StaggerBridgeTicks;
	int NearbyReuseMs;
	bool MeasureMissionDispatch;
	bool MeasureExpansionCe;
	bool LodEnabled;
	int LodFullMeters = 500;
	int LodVirtualMeters = 1500;
	int LodHysteresisMeters = 150;
	int LodQuietSeconds = 8;
	int LodNearbyReuseMs = 2800;
}

class SgcPerformance
{
	static const int UPDATE = 0;
	static const int INVENTORY = 1;
	static const int NEARBY = 2;
	static const int SNAPSHOT = 3;
	static const int BRIDGE_TICK = 4;
	static const int NEARBY_QUERY = 5;
	static const int CHECKPOINT = 6;
	private static const int PHASES = 7;
	private static const int LAST_BUCKET_MS = 250;
	private static const string SETTINGS_FILE = "$profile:IsuSurvivor/sgc_performance.json";

	private static bool s_StaggerBridgeTicks;
	private static int s_NearbyReuseMs;
	private static int s_WindowSeconds;
	private static bool s_MeasureMissionDispatch;
	private static float s_WindowStarted;
	private static float s_LastFrame = -1;
	private static int s_Frames;
	private static int s_FramesOver50Ms;
	private static int s_FramesOver100Ms;
	private static float s_MaxGapMs;
	private static int s_MaxGapBridgeCalls;
	private static float s_MaxGapBridgeMs;
	private static float s_MaxGapQueryMs;
	private static float s_MaxGapBeforeMissionMs = -1.0;
	private static float s_MaxGapParentMs = -1.0;
	private static bool s_MaxGapCeMeasured;
	private static int s_MaxGapCeCalls;
	private static float s_MaxGapCeMs;
	private static float s_MaxTimesliceMs;
	private static int s_BridgeCallsThisFrame;
	private static int s_MaxBridgeCallsPerFrame;
	private static float s_BridgeMsThisFrame;
	private static float s_QueryMsThisFrame;
	private static float s_MaxBridgeMsPerFrame;
	private static ref array<int> s_FrameBuckets = new array<int>();
	private static ref array<int> s_PhaseCalls = new array<int>();
	private static ref array<float> s_PhaseTotalMs = new array<float>();
	private static ref array<float> s_PhaseMaxMs = new array<float>();

	static void Init()
	{
		if (!FileExist(SETTINGS_FILE))
			return;

		SgcPerformanceSettings settings;
		string error;
		if (!JsonFileLoader<SgcPerformanceSettings>.LoadFile(SETTINGS_FILE, settings, error) || !settings || settings.Version != 1)
		{
			Print("[SgcPerf] Invalid performance settings. Using legacy bridge scheduling.");
			return;
		}

		s_StaggerBridgeTicks = settings.StaggerBridgeTicks;
		s_NearbyReuseMs = Math.Clamp(settings.NearbyReuseMs, 0, 4000);
		SgcSimulationLod.Configure(settings);
		GetGame().GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(RefreshNearbySettings, 5000, true);
		if (settings.FrameSampleSeconds > 0)
			s_WindowSeconds = Math.Clamp(settings.FrameSampleSeconds, 10, 120);

		if (!s_WindowSeconds)
			return;

		s_MeasureMissionDispatch = settings.MeasureMissionDispatch;
		SgcExpansionCeTiming.Configure(settings.MeasureExpansionCe);
		for (int bucket = 0; bucket <= LAST_BUCKET_MS; bucket++)
			s_FrameBuckets.Insert(0);

		for (int phase = 0; phase < PHASES; phase++)
		{
			s_PhaseCalls.Insert(0);
			s_PhaseTotalMs.Insert(0.0);
			s_PhaseMaxMs.Insert(0.0);
		}
	}

	static bool StaggerBridgeTicks()
	{
		return s_StaggerBridgeTicks;
	}

	static int NearbyReuseMs()
	{
		return s_NearbyReuseMs;
	}

	static bool MeasureMissionDispatch()
	{
		return s_MeasureMissionDispatch;
	}

	private static void RefreshNearbySettings()
	{
		SgcPerformanceSettings settings;
		string error;
		if (!JsonFileLoader<SgcPerformanceSettings>.LoadFile(SETTINGS_FILE, settings, error) || !settings || settings.Version != 1)
			return;

		s_MeasureMissionDispatch = s_WindowSeconds > 0 && settings.MeasureMissionDispatch;
		SgcExpansionCeTiming.Configure(s_WindowSeconds > 0 && settings.MeasureExpansionCe);
		SgcSimulationLod.Configure(settings);
		int interval = Math.Clamp(settings.NearbyReuseMs, 0, 4000);
		if (interval == s_NearbyReuseMs)
			return;

		s_NearbyReuseMs = interval;
		Print("[SgcPerf] nearby_reuse_ms=" + interval.ToString() + " uptime=" + GetGame().GetTickTime().ToString());
	}

	static float Begin()
	{
		if (!s_WindowSeconds)
			return -1;
		return GetGame().GetTickTime();
	}

	static float EndPhase(int phase, float started)
	{
		if (started < 0)
			return started;

		float now = GetGame().GetTickTime();
		float duration = (now - started) * 1000.0;
		s_PhaseCalls[phase] = s_PhaseCalls[phase] + 1;
		s_PhaseTotalMs[phase] = s_PhaseTotalMs[phase] + duration;
		s_PhaseMaxMs[phase] = Math.Max(s_PhaseMaxMs[phase], duration);
		if (phase == BRIDGE_TICK)
		{
			s_BridgeCallsThisFrame++;
			s_BridgeMsThisFrame += duration;
		}
		else if (phase == NEARBY_QUERY)
		{
			s_QueryMsThisFrame += duration;
		}
		return now;
	}

	static void RecordFrame(float timeslice, float missionEntry, float parentFinished)
	{
		if (!s_WindowSeconds)
			return;

		float now = GetGame().GetTickTime();
		if (s_LastFrame < 0)
		{
			s_LastFrame = now;
			s_WindowStarted = now;
			s_BridgeCallsThisFrame = 0;
			s_BridgeMsThisFrame = 0;
			s_QueryMsThisFrame = 0;
			SgcExpansionCeTiming.ResetFrame();
			SgcExpansionCeTiming.ResetWindow();
			return;
		}

		float previousFrame = s_LastFrame;
		float gapMs = (now - previousFrame) * 1000.0;
		s_LastFrame = now;
		int bucket = Math.Clamp(Math.Ceil(gapMs), 0, LAST_BUCKET_MS);
		s_FrameBuckets[bucket] = s_FrameBuckets[bucket] + 1;
		s_Frames++;
		if (gapMs >= 50.0)
			s_FramesOver50Ms++;
		if (gapMs >= 100.0)
			s_FramesOver100Ms++;
		if (gapMs > s_MaxGapMs)
		{
			s_MaxGapMs = gapMs;
			s_MaxGapBridgeCalls = s_BridgeCallsThisFrame;
			s_MaxGapBridgeMs = s_BridgeMsThisFrame;
			s_MaxGapQueryMs = s_QueryMsThisFrame;
			s_MaxGapCeMeasured = SgcExpansionCeTiming.Enabled;
			if (s_MaxGapCeMeasured)
			{
				s_MaxGapCeCalls = SgcExpansionCeTiming.FrameCalls;
				s_MaxGapCeMs = SgcExpansionCeTiming.FrameMs;
			}
			s_MaxGapBeforeMissionMs = -1.0;
			s_MaxGapParentMs = -1.0;
			if (missionEntry >= previousFrame && parentFinished >= missionEntry)
			{
				s_MaxGapBeforeMissionMs = (missionEntry - previousFrame) * 1000.0;
				s_MaxGapParentMs = (parentFinished - missionEntry) * 1000.0;
			}
		}
		s_MaxTimesliceMs = Math.Max(s_MaxTimesliceMs, timeslice * 1000.0);
		s_MaxBridgeCallsPerFrame = Math.Max(s_MaxBridgeCallsPerFrame, s_BridgeCallsThisFrame);
		s_MaxBridgeMsPerFrame = Math.Max(s_MaxBridgeMsPerFrame, s_BridgeMsThisFrame);
		s_BridgeCallsThisFrame = 0;
		s_BridgeMsThisFrame = 0;
		s_QueryMsThisFrame = 0;
		if (SgcExpansionCeTiming.Enabled)
			SgcExpansionCeTiming.ResetFrame();

		if (now - s_WindowStarted >= s_WindowSeconds)
			Report(now);
	}

	private static void Report(float now)
	{
		string phases;
		array<string> phaseNames = {"update", "inventory", "nearby", "snapshot", "bridge", "nearby_query", "checkpoint"};
		for (int phase = 0; phase < PHASES; phase++)
		{
			phases += " " + phaseNames[phase] + "=" + s_PhaseCalls[phase].ToString() + "," + s_PhaseTotalMs[phase].ToString() + "," + s_PhaseMaxMs[phase].ToString();
			s_PhaseCalls[phase] = 0;
			s_PhaseTotalMs[phase] = 0;
			s_PhaseMaxMs[phase] = 0;
		}
		if (SgcExpansionCeTiming.Enabled || SgcExpansionCeTiming.WindowCalls > 0)
		{
			phases += " expansion_ce=" + SgcExpansionCeTiming.WindowCalls.ToString();
			phases += "," + SgcExpansionCeTiming.WindowMs.ToString() + "," + SgcExpansionCeTiming.MaxCallMs.ToString();
			SgcExpansionCeTiming.ResetWindow();
		}

		string buckets;
		for (int bucket = 0; bucket <= LAST_BUCKET_MS; bucket++)
		{
			int count = s_FrameBuckets[bucket];
			if (!count)
				continue;
			if (buckets != "")
				buckets += ",";
			buckets += bucket.ToString() + ":" + count.ToString();
			s_FrameBuckets[bucket] = 0;
		}

		float seconds = now - s_WindowStarted;
		string mode = "legacy";
		if (s_StaggerBridgeTicks)
			mode = "staggered";

		string gapWork = " worst_gap_bridge_calls=" + s_MaxGapBridgeCalls.ToString() + " worst_gap_bridge_ms=" + s_MaxGapBridgeMs.ToString() + " worst_gap_query_ms=" + s_MaxGapQueryMs.ToString();
		if (s_MaxGapBeforeMissionMs >= 0.0)
			gapWork += " worst_gap_before_mission_ms=" + s_MaxGapBeforeMissionMs.ToString() + " worst_gap_mission_parent_ms=" + s_MaxGapParentMs.ToString();
		if (s_MaxGapCeMeasured)
			gapWork += " worst_gap_expansion_ce_calls=" + s_MaxGapCeCalls.ToString() + " worst_gap_expansion_ce_ms=" + s_MaxGapCeMs.ToString();
		string window = "[SgcPerf] mode=" + mode + " uptime=" + now.ToString() + " seconds=" + seconds.ToString();
		window += " frames=" + s_Frames.ToString() + " over50=" + s_FramesOver50Ms.ToString() + " over100=" + s_FramesOver100Ms.ToString();
		window += " max_gap_ms=" + s_MaxGapMs.ToString() + " max_timeslice_ms=" + s_MaxTimesliceMs.ToString();
		window += " max_bridge_calls=" + s_MaxBridgeCallsPerFrame.ToString() + " max_bridge_ms=" + s_MaxBridgeMsPerFrame.ToString() + " nearby_reuse_ms=" + s_NearbyReuseMs.ToString();
		Print(window + gapWork + phases + " gap_buckets=" + buckets);

		s_WindowStarted = now;
		s_Frames = 0;
		s_FramesOver50Ms = 0;
		s_FramesOver100Ms = 0;
		s_MaxGapMs = 0;
		s_MaxGapBridgeCalls = 0;
		s_MaxGapBridgeMs = 0;
		s_MaxGapQueryMs = 0;
		s_MaxGapBeforeMissionMs = -1.0;
		s_MaxGapParentMs = -1.0;
		s_MaxGapCeMeasured = false;
		s_MaxGapCeCalls = 0;
		s_MaxGapCeMs = 0.0;
		s_MaxTimesliceMs = 0;
		s_MaxBridgeCallsPerFrame = 0;
		s_MaxBridgeMsPerFrame = 0;
	}
}
