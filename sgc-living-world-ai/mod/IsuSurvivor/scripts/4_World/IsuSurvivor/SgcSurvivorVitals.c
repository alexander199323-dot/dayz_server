class SgcSurvivorVitals
{
	private static bool s_Restoring;

	static bool LoadGroup(string path, out eAIGroup group)
	{
		bool previousScope = s_Restoring;
		s_Restoring = true;
		bool loaded = eAIGroup.Load(path, group);
		s_Restoring = previousScope;
		return loaded;
	}

#ifdef EXPANSION_MODSTORAGE
	static bool IsRestoring(Man owner)
	{
		eAIBase survivor = eAIBase.Cast(owner);
		return s_Restoring && survivor && ExpansionEntityStorageModule.IsCurrentRootEntity(survivor);
	}
#endif
}

#ifdef EXPANSION_MODSTORAGE
modded class PlayerStatBase
{
	override void SetByFloat(float value)
	{
		int stat = GetType();
		if ((stat == EPlayerStats_current.ENERGY || stat == EPlayerStats_current.WATER) && SgcSurvivorVitals.IsRestoring(m_Player))
		{
			// Expansion reads into the one-argument base setter. Vanilla 1.30 overrides SetByFloatEx.
			SetByFloatEx(value, "SGC native restore");
			return;
		}
		super.SetByFloat(value);
	}
}
#endif
