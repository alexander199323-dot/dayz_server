class SgcPerformanceSettings
{
	int Version = 1;
	int FrameSampleSeconds;
	bool StaggerBridgeTicks;
	int NearbyReuseMs;
}

class SgcPerformance
{
	static const int UPDATE = 0;
	static const int INVENTORY = 1;
	static const int NEARBY = 2;
	static const int SNAPSHOT = 3;
	static const int BRIDGE_TICK = 4;
	static const int NEARBY_QUERY = 5;
	private static const int PHASES = 6;
	private static const int LAST_BUCKET_MS = 250;
	private static const string SETTINGS_FILE = "$profile:IsuSurvivor/sgc_performance.json";

	private static bool s_StaggerBridgeTicks;
	private static int s_NearbyReuseMs;
	private static int s_WindowSeconds;
	private static float s_WindowStarted;
	private static float s_LastFrame = -1;
	private static int s_Frames;
	private static int s_FramesOver50Ms;
	private static int s_FramesOver100Ms;
	private static float s_MaxGapMs;
	private static float s_MaxTimesliceMs;
	private static int s_BridgeCallsThisFrame;
	private static int s_MaxBridgeCallsPerFrame;
	private static float s_BridgeMsThisFrame;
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
		GetGame().GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(RefreshNearbySettings, 5000, true);
		if (settings.FrameSampleSeconds > 0)
			s_WindowSeconds = Math.Clamp(settings.FrameSampleSeconds, 10, 120);

		if (!s_WindowSeconds)
			return;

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

	private static void RefreshNearbySettings()
	{
		SgcPerformanceSettings settings;
		string error;
		if (!JsonFileLoader<SgcPerformanceSettings>.LoadFile(SETTINGS_FILE, settings, error) || !settings || settings.Version != 1)
			return;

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
		return now;
	}

	static void RecordFrame(float timeslice)
	{
		if (!s_WindowSeconds)
			return;

		float now = GetGame().GetTickTime();
		if (s_LastFrame < 0)
		{
			s_LastFrame = now;
			s_WindowStarted = now;
			return;
		}

		float gapMs = (now - s_LastFrame) * 1000.0;
		s_LastFrame = now;
		int bucket = Math.Clamp(Math.Ceil(gapMs), 0, LAST_BUCKET_MS);
		s_FrameBuckets[bucket] = s_FrameBuckets[bucket] + 1;
		s_Frames++;
		if (gapMs >= 50.0)
			s_FramesOver50Ms++;
		if (gapMs >= 100.0)
			s_FramesOver100Ms++;
		s_MaxGapMs = Math.Max(s_MaxGapMs, gapMs);
		s_MaxTimesliceMs = Math.Max(s_MaxTimesliceMs, timeslice * 1000.0);
		s_MaxBridgeCallsPerFrame = Math.Max(s_MaxBridgeCallsPerFrame, s_BridgeCallsThisFrame);
		s_MaxBridgeMsPerFrame = Math.Max(s_MaxBridgeMsPerFrame, s_BridgeMsThisFrame);
		s_BridgeCallsThisFrame = 0;
		s_BridgeMsThisFrame = 0;

		if (now - s_WindowStarted >= s_WindowSeconds)
			Report(now);
	}

	private static void Report(float now)
	{
		string phases;
		array<string> phaseNames = {"update", "inventory", "nearby", "snapshot", "bridge", "nearby_query"};
		for (int phase = 0; phase < PHASES; phase++)
		{
			phases += " " + phaseNames[phase] + "=" + s_PhaseCalls[phase].ToString() + "," + s_PhaseTotalMs[phase].ToString() + "," + s_PhaseMaxMs[phase].ToString();
			s_PhaseCalls[phase] = 0;
			s_PhaseTotalMs[phase] = 0;
			s_PhaseMaxMs[phase] = 0;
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

		Print("[SgcPerf] mode=" + mode + " uptime=" + now.ToString() + " seconds=" + seconds.ToString() + " frames=" + s_Frames.ToString() + " over50=" + s_FramesOver50Ms.ToString() + " over100=" + s_FramesOver100Ms.ToString() + " max_gap_ms=" + s_MaxGapMs.ToString() + " max_timeslice_ms=" + s_MaxTimesliceMs.ToString() + " max_bridge_calls=" + s_MaxBridgeCallsPerFrame.ToString() + " max_bridge_ms=" + s_MaxBridgeMsPerFrame.ToString() + " nearby_reuse_ms=" + s_NearbyReuseMs.ToString() + phases + " gap_buckets=" + buckets);

		s_WindowStarted = now;
		s_Frames = 0;
		s_FramesOver50Ms = 0;
		s_FramesOver100Ms = 0;
		s_MaxGapMs = 0;
		s_MaxTimesliceMs = 0;
		s_MaxBridgeCallsPerFrame = 0;
		s_MaxBridgeMsPerFrame = 0;
	}
}
