// A server-owned identifier for the persistent pilot group. Never use a player UID.
modded class eAIBase
{
	string SgcTerritoryOwnerID()
	{
		eAIGroup group = GetGroup();
		if (group && group.m_Persist && group.m_BaseName == "SGC_viktor" && group.GetLeader() == this)
			return "sgc:viktor";
		string team;
		if (group && group.m_Persist && SgcSurvivorSocial.Teams.Find(this, team) && team.IndexOf("sgc-squad-") == 0)
			return "sgc:" + team;
		return "";
	}

	override bool IsInsideOwnTerritory(float territorySize = -1)
	{
		string owner = SgcTerritoryOwnerID();
		if (GetGame().IsDedicatedServer() && owner != "")
		{
			ExpansionTerritoryModule module;
			CF_Modules<ExpansionTerritoryModule>.Get(module);
			if (module && module.SgcOwnsSite(owner, GetPosition(), territorySize))
				return true;
		}
		return super.IsInsideOwnTerritory(territorySize);
	}
}

modded class ExpansionTerritoryModule
{
	bool SgcOwnsSite(string owner, vector position, float territorySize = -1)
	{
		TerritoryFlag flag = GetFlagAtPosition3D(position, territorySize);
		return flag && flag.GetOwnerID() == owner;
	}

	bool SgcCanClaimSite(eAIBase survivor, vector position)
	{
		if (!GetGame().IsDedicatedServer() || !survivor || !survivor.IsAlive() || survivor.Expansion_IsInSafeZone())
			return false;
		string owner = survivor.SgcTerritoryOwnerID();
		if (owner == "" || !GetExpansionSettings().GetTerritory().EnableTerritories || GetPlayerTerritoriesCount(owner) > 0)
			return false;
		float separation = GetExpansionSettings().GetTerritory().TerritorySize * 2.0;
		float perimeter = GetExpansionSettings().GetTerritory().TerritoryPerimeterSize;
		return !IsInTerritoryOrPerimeter(position, separation, perimeter);
	}

	bool SgcRegisterFlag(eAIBase survivor, TerritoryFlag flag)
	{
		if (!flag || flag.GetOwnerID() != "" || flag.HasExpansionTerritoryInformation() || !SgcCanClaimSite(survivor, flag.GetPosition()))
			return false;

		string owner = survivor.SgcTerritoryOwnerID();
		int territoryID = m_NextTerritoryID;
		ExpansionTerritory territory = new ExpansionTerritory(territoryID, "SGC Viktor Camp", 1, owner, flag.GetPosition(), flag.GetFlagTexturePath());
		territory.AddMember(owner, "Viktor", true);
		flag.SetOwnerID(owner);
		flag.SetTerritoryID(territoryID);
		flag.SetIsExpansionTerritoryFlag(true);
		flag.SetTerritory(territory);
		AddTerritoryFlag(flag, territoryID);
		UpdateClient(territoryID);
		return GetTerritoryFlag(territoryID) == flag;
	}
}
