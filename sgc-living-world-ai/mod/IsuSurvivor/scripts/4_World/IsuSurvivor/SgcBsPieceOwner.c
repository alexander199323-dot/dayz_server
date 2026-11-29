#ifdef BS_BaseBuilding
modded class BSBB_Base
{
	bool SgcBindNewBsPieceOwner(string owner)
	{
		if (!GetGame().IsDedicatedServer() || owner.IndexOf("sgc:sgc-squad-") != 0)
			return false;
		if (m_BSOwner == owner)
			return true;
		if (m_BSOwner != "")
			return false;
		m_BSOwner = owner;
		BSBB_UpdateOwnerHash();
		SetSynchDirty();
		return BSBB_Owner() == owner;
	}
}
#endif
