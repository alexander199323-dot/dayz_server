#ifdef BS_BaseBuilding
modded class BSBB_TerritoryExpansion
{
	override protected string ExpUid(Man player)
	{
		eAIBase survivor = eAIBase.Cast(player);
		if (GetGame().IsDedicatedServer() && survivor)
		{
			string owner = survivor.SgcTerritoryOwnerID();
			if (owner != "")
				return owner;
		}
		return super.ExpUid(player);
	}
}
#endif
