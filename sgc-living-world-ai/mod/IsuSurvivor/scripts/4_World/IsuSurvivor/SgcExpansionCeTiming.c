class SgcExpansionCeTiming
{
	static bool Enabled;
	static int FrameCalls;
	static float FrameMs;
	static int WindowCalls;
	static float WindowMs;
	static float MaxCallMs;

	static void Configure(bool enabled)
	{
		if (Enabled && !enabled)
			ResetFrame();
		Enabled = enabled;
	}

	static void Record(float started)
	{
		float duration = (GetGame().GetTickTime() - started) * 1000.0;
		FrameCalls++;
		FrameMs += duration;
		WindowCalls++;
		WindowMs += duration;
		MaxCallMs = Math.Max(MaxCallMs, duration);
	}

	static void ResetFrame()
	{
		FrameCalls = 0;
		FrameMs = 0.0;
	}

	static void ResetWindow()
	{
		WindowCalls = 0;
		WindowMs = 0.0;
		MaxCallMs = 0.0;
	}
}
