class SgcSurvivorCheckpoint
{
	// Expansion 1.30 group archive version. A changed native layout must keep the restore guard.
	private static const int GROUP_FORMAT = 1;

	static string Save(eAIGroup group, eAIBase survivor)
	{
		if (eAIGroup.VERSION != GROUP_FORMAT || !group || !survivor || group.Count() != 1 || group.GetLeader() != survivor)
			return "unsupported_group";

		string directory = eAIGroup.GetStorageDirectory(group.m_BaseName);
		string groupPath = directory + eAIGroup.BASENAME;
		int member = survivor.m_eAI_GroupMemberID;
		string memberPath = directory + member.ToString() + ".bin";
		DayZPlayerImplement formationLeader = group.GetFormationLeader();
		eAIFaction faction = group.GetFaction();
		if (!formationLeader || !faction || member < 0 || !FileExist(memberPath))
			return "incomplete_group";

		FileSerializer archive = new FileSerializer();
		if (!archive.Open(groupPath, FileMode.READ))
			return "group_read_failed";
		int version;
		bool supported = archive.Read(version) && version == GROUP_FORMAT;
		archive.Close();
		if (!supported)
			return "unsupported_archive";

		TIntArray roaming = {};
		foreach (ExpansionAIRoamingLocation location : group.m_RoamingLocations)
		{
			if (!location || location.m_Index < 0)
				return "invalid_roaming_location";
			roaming.Insert(location.m_Index);
		}

		if (!ExpansionEntityStorageModule.SaveToFile(survivor, memberPath))
			return "member_write_failed";
		if (!archive.Open(groupPath, FileMode.WRITE))
			return "group_open_failed";

		// Keep the installed Expansion loader's field order for a persistent, single-member group.
		bool written = archive.Write(GROUP_FORMAT) && archive.Write(formationLeader.GetPosition());
		written = written && archive.Write(faction.GetTypeID()) && archive.Write(group.GetName());
		written = written && archive.Write(1) && archive.Write(member) && archive.Write(roaming.Count());
		foreach (int index : roaming)
			written = written && archive.Write(index);
		archive.Close();
		if (!written)
			return "group_write_failed";
		return "";
	}
}
