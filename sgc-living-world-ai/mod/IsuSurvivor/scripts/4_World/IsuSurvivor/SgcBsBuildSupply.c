#ifdef BS_BaseBuilding
class SgcBsSupplyScope
{
	static PlayerBase Actor;
	static string Owner;
	static vector Site;
}

modded class BSBB_Materials
{
	override static void Sources(PlayerBase player, float radio, array<ItemBase> exit)
	{
		super.Sources(player, radio, exit);
		if (!GetGame().IsDedicatedServer() || !player || player != SgcBsSupplyScope.Actor)
			return;
		for (int i = exit.Count() - 1; i >= 0; i--)
		{
			ItemBase item = exit[i];
			if (!item || (item.GetHierarchyRootPlayer() != player && !item.SgcBsSupplyFor(SgcBsSupplyScope.Owner, SgcBsSupplyScope.Site)))
				exit.RemoveOrdered(i);
		}
	}
}

modded class ItemBase
{
	// Store custody on the actual DayZ item through CF's versioned stream.
	string m_SgcBsSupplyOwner;
	vector m_SgcBsSupplySite;

	bool SgcBsSupplyFor(string owner, vector site)
	{
		if (m_SgcBsSupplyOwner == "" || m_SgcBsSupplyOwner != owner || GetHierarchyParent())
			return false;
		vector saved = m_SgcBsSupplySite;
		saved[1] = site[1];
		return vector.Distance(saved, site) <= 0.35;
	}

	override void EEItemLocationChanged(notnull InventoryLocation oldLoc, notnull InventoryLocation newLoc)
	{
		super.EEItemLocationChanged(oldLoc, newLoc);
		if (m_SgcBsSupplyOwner != "" && newLoc.GetType() != InventoryLocationType.GROUND)
			m_SgcBsSupplyOwner = "";
	}

	override void CF_OnStoreSave(CF_ModStorageMap storage)
	{
		super.CF_OnStoreSave(storage);
		if (m_SgcBsSupplyOwner == "" || GetHierarchyParent())
			return;
		CF_ModStorage data = storage["IsuSurvivor"];
		if (!data)
			return;
		data.Write(m_SgcBsSupplyOwner);
		data.Write(m_SgcBsSupplySite);
	}

	override bool CF_OnStoreLoad(CF_ModStorageMap storage)
	{
		if (!super.CF_OnStoreLoad(storage))
			return false;
		CF_ModStorage data = storage["IsuSurvivor"];
		string owner;
		vector site;
		if (data && data.Read(owner) && owner.IndexOf("sgc:sgc-squad-") == 0 && data.Read(site))
		{
			m_SgcBsSupplyOwner = owner;
			m_SgcBsSupplySite = site;
		}
		return true;
	}
}
#endif
