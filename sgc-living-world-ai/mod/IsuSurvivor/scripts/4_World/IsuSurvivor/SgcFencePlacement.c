// Only eAI requests carrying this test payload override the placement transform.
class SgcFencePlacementParams : Param
{
	vector Position;
	vector Orientation;
}

modded class ActionDeployObject
{
	override bool SetupAction(PlayerBase player, ActionTarget target, ItemBase item, out ActionData action_data, Param extra_data = NULL)
	{
		SgcFencePlacementParams request = SgcFencePlacementParams.Cast(extra_data);
		if (!request)
			return super.SetupAction(player, target, item, action_data, extra_data);

		if (!GetGame().IsDedicatedServer() || !eAIBase.Cast(player) || (!FenceKit.Cast(item) && !TerritoryFlagKit.Cast(item)))
			return false;

		player.SetLocalProjectionPosition(request.Position);
		player.SetLocalProjectionOrientation(request.Orientation);
		if (!Can(player, target, item) || !super.SetupAction(player, target, item, action_data, extra_data))
		{
			player.SetLocalProjectionPosition(vector.Zero);
			player.SetLocalProjectionOrientation(vector.Zero);
			return false;
		}

		PlaceObjectActionData placement = PlaceObjectActionData.Cast(action_data);
		if (!placement)
			return false;

		placement.m_Position = request.Position;
		placement.m_Orientation = request.Orientation;
		return true;
	}
}
