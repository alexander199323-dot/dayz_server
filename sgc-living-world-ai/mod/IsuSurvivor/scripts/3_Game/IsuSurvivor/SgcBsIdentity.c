#ifdef BS_BaseBuilding
class SgcBsPlacementIdentity
{
	static Man s_Pilot;
	static string s_Owner;

	static string OwnerId(Man player)
	{
		if (player && player == s_Pilot)
			return s_Owner;
		return "";
	}
}

modded class BSBB_TerritoryBS
{
	override static string PlainId(Man player)
	{
		if (GetGame().IsDedicatedServer() && player)
		{
			string owner = SgcBsPlacementIdentity.OwnerId(player);
			if (owner != "")
				return owner;
		}
		return super.PlainId(player);
	}

	override static string NameOf(Man player)
	{
		if (GetGame().IsDedicatedServer() && player && SgcBsPlacementIdentity.OwnerId(player) != "")
		{
			string owner = SgcBsPlacementIdentity.OwnerId(player);
			if (owner == "sgc:viktor")
				return "Viktor";
			return owner;
		}
		return super.NameOf(player);
	}
}
#endif
