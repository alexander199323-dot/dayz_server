class SgcFenceBuildParams : Param
{
	string PartName;

	static bool IsSupportedPart(string partName)
	{
		return partName == "base" || partName == "wall_base_down" || partName == "wall_base_up" || partName == "wall_wood_down" || partName == "wall_wood_up";
	}
}

modded class ActionBuildPart
{
	override bool SetupAction(PlayerBase player, ActionTarget target, ItemBase item, out ActionData action_data, Param extra_data = NULL)
	{
		SgcFenceBuildParams request = SgcFenceBuildParams.Cast(extra_data);
		if (!request)
			return super.SetupAction(player, target, item, action_data, extra_data);

		Fence fence = Fence.Cast(target.GetObject());
		if (!GetGame().IsDedicatedServer() || !eAIBase.Cast(player) || !fence || !Can(player, target, item))
			return false;

		ConstructionBase construction = ConstructionBase.Cast(fence.GetConstructionBasic());
		if (!construction)
			return false;
		ConstructionPart part = construction.GetConstructionPart(request.PartName);
		if (!part || !SgcFenceBuildParams.IsSupportedPart(request.PartName) || !construction.CanBuildPart(request.PartName, item, true))
			return false;

		if (!super.SetupAction(player, target, item, action_data, extra_data))
			return false;
		BuildPartActionData.Cast(action_data).m_PartType = request.PartName;
		return true;
	}
}
