class SgcLodSlot
{
	static const int FULL = 1;
	static const int REDUCED = 2;
	private int m_Tier = FULL;
	private int m_Revision = -1;
	private float m_DistantSince = -1;

	int Update(int revision, float now, float protectedDistance, bool protectedWork, int fullMeters, int hysteresisMeters, int quietSeconds)
	{
		if (m_Revision != revision)
		{
			m_Revision = revision;
			m_Tier = FULL;
			m_DistantSince = -1;
		}

		if (protectedWork || protectedDistance <= fullMeters)
		{
			m_Tier = FULL;
			m_DistantSince = -1;
			return FULL;
		}

		if (m_Tier == REDUCED)
			return REDUCED;

		if (protectedDistance < fullMeters + hysteresisMeters)
		{
			m_DistantSince = -1;
			return FULL;
		}

		if (m_DistantSince < 0)
			m_DistantSince = now;
		if (now - m_DistantSince >= quietSeconds)
			m_Tier = REDUCED;
		return m_Tier;
	}
}

class SgcSimulationLod
{
	private static bool s_Enabled;
	private static int s_FullMeters = 500;
	private static int s_VirtualMeters = 1500;
	private static int s_HysteresisMeters = 150;
	private static int s_QuietSeconds = 8;
	private static int s_ReuseMs = 2800;
	private static int s_Revision;
	private static float s_NextPlayerRead;
	private static ref array<vector> s_PlayerPositions = new array<vector>();
	private static ref array<float> s_PlayerMargins = new array<float>();

	static void Configure(SgcPerformanceSettings settings)
	{
		int fullMeters = Math.Clamp(settings.LodFullMeters, 250, 1250);
		int virtualMeters = Math.Clamp(settings.LodVirtualMeters, fullMeters + 250, 4000);
		int hysteresis = Math.Clamp(settings.LodHysteresisMeters, 50, 500);
		int quiet = Math.Clamp(settings.LodQuietSeconds, 2, 60);
		int reuse = Math.Clamp(settings.LodNearbyReuseMs, 1000, 4000);
		bool sameDistance = fullMeters == s_FullMeters && virtualMeters == s_VirtualMeters && hysteresis == s_HysteresisMeters;
		bool sameInterval = quiet == s_QuietSeconds && reuse == s_ReuseMs;
		if (s_Enabled == settings.LodEnabled && sameDistance && sameInterval)
			return;

		bool wasEnabled = s_Enabled;
		s_Enabled = settings.LodEnabled;
		s_FullMeters = fullMeters;
		s_VirtualMeters = virtualMeters;
		s_HysteresisMeters = hysteresis;
		s_QuietSeconds = quiet;
		s_ReuseMs = reuse;
		s_Revision++;
		s_NextPlayerRead = 0;
		s_PlayerPositions.Clear();
		s_PlayerMargins.Clear();
		if (wasEnabled || s_Enabled)
		{
			string value = "0";
			if (s_Enabled)
				value = "1";
			Print("[SgcLod] enabled=" + value + " uptime=" + GetGame().GetTickTime().ToString());
		}
	}

	static bool Enabled()
	{
		return s_Enabled;
	}

	private static void RefreshPlayers(float now)
	{
		if (now < s_NextPlayerRead)
			return;

		s_NextPlayerRead = now + 0.5;
		s_PlayerPositions.Clear();
		s_PlayerMargins.Clear();
		array<Man> players = new array<Man>();
		GetGame().GetPlayers(players);
		foreach (Man man : players)
		{
			PlayerBase player = PlayerBase.Cast(man);
			if (!player || !player.GetIdentity() || !player.IsAlive())
				continue;
#ifdef EXPANSIONMODAI
			if (player.IsAI())
				continue;
#endif

			s_PlayerPositions.Insert(player.GetPosition());
			s_PlayerMargins.Insert(ApproachMargin(player.IsInTransport()));
		}
	}

	static float ApproachMargin(bool inTransport)
	{
		// Protect the distance a player could cover during three seconds.
		if (inTransport)
			return 300.0;
		return 40.0;
	}

	static float ProtectedDistance(vector survivor, vector player, float margin)
	{
		float x = survivor[0] - player[0];
		float z = survivor[2] - player[2];
		return Math.Max(0.0, Math.Sqrt(x * x + z * z) - margin);
	}

	static int ObservationReuse(SgcLodSlot slot, vector position, float now, bool protectedWork, IsuNpcState npc)
	{
		float distance = 0.0;
		if (!protectedWork)
		{
			RefreshPlayers(now);
			distance = 1000000.0;
			for (int index = 0; index < s_PlayerPositions.Count(); index++)
				distance = Math.Min(distance, ProtectedDistance(position, s_PlayerPositions[index], s_PlayerMargins[index]));
		}
		npc.sgc_lod_tier = slot.Update(s_Revision, now, distance, protectedWork, s_FullMeters, s_HysteresisMeters, s_QuietSeconds);
		npc.sgc_lod_virtual_candidate = false;
		if (npc.sgc_lod_tier != SgcLodSlot.REDUCED)
			return 0;

		npc.sgc_lod_virtual_candidate = distance >= s_VirtualMeters + s_HysteresisMeters;
		return s_ReuseMs;
	}
}
