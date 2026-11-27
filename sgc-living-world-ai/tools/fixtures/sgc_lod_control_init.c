void SgcVerifyLodStep(string name, int actual, int expected)
{
	if (actual == expected)
		Print("[SgcLodFixture] " + name + " pass");
	else
		Print("[SgcLodFixture] " + name + " fail");
}

void main()
{
	SgcLodSlot slot = new SgcLodSlot();
	SgcVerifyLodStep("near_full", slot.Update(1, 1, 500, false, 500, 150, 8), SgcLodSlot.FULL);
	SgcVerifyLodStep("first_distant", slot.Update(1, 10, 900, false, 500, 150, 8), SgcLodSlot.FULL);
	SgcVerifyLodStep("quiet_delay", slot.Update(1, 17, 900, false, 500, 150, 8), SgcLodSlot.FULL);
	SgcVerifyLodStep("distant_reduced", slot.Update(1, 18, 900, false, 500, 150, 8), SgcLodSlot.REDUCED);
	SgcVerifyLodStep("hysteresis_holds", slot.Update(1, 19, 590, false, 500, 150, 8), SgcLodSlot.REDUCED);
	SgcVerifyLodStep("approach_promotes", slot.Update(1, 20, 500, false, 500, 150, 8), SgcLodSlot.FULL);
	SgcVerifyLodStep("departure_waits", slot.Update(1, 21, 900, false, 500, 150, 8), SgcLodSlot.FULL);
	SgcVerifyLodStep("quiet_reduces_again", slot.Update(1, 29, 900, false, 500, 150, 8), SgcLodSlot.REDUCED);
	SgcVerifyLodStep("transaction_promotes", slot.Update(1, 30, 900, true, 500, 150, 8), SgcLodSlot.FULL);
	SgcVerifyLodStep("released_task_waits", slot.Update(1, 31, 900, false, 500, 150, 8), SgcLodSlot.FULL);
	SgcVerifyLodStep("released_task_reduces", slot.Update(1, 39, 900, false, 500, 150, 8), SgcLodSlot.REDUCED);
	SgcVerifyLodStep("config_revision_resets", slot.Update(2, 40, 900, false, 500, 150, 8), SgcLodSlot.FULL);
	vector survivor = "0 0 0";
	vector person = "720 200 0";
	SgcVerifyLodStep("walking_margin", Math.Round(SgcSimulationLod.ProtectedDistance(survivor, person, SgcSimulationLod.ApproachMargin(false))), 680);
	SgcVerifyLodStep("vehicle_margin", Math.Round(SgcSimulationLod.ProtectedDistance(survivor, person, SgcSimulationLod.ApproachMargin(true))), 420);

	SgcPerformanceSettings settings = new SgcPerformanceSettings();
	settings.LodEnabled = true;
	SgcSimulationLod.Configure(settings);
	SgcLodSlot emptyServerSlot = new SgcLodSlot();
	IsuNpcState state = new IsuNpcState();
	float now = GetGame().GetTickTime();
	SgcVerifyLodStep("native_empty_waits", SgcSimulationLod.ObservationReuse(emptyServerSlot, survivor, now, false, state), 0);
	SgcVerifyLodStep("native_empty_reuses", SgcSimulationLod.ObservationReuse(emptyServerSlot, survivor, now + 9, false, state), 2800);
	int candidate = 0;
	if (state.sgc_lod_virtual_candidate)
		candidate = 1;
	SgcVerifyLodStep("native_far_candidate", candidate, 1);
	SgcVerifyLodStep("native_protected_fresh", SgcSimulationLod.ObservationReuse(emptyServerSlot, survivor, now + 10, true, state), 0);
	settings.LodEnabled = false;
	SgcSimulationLod.Configure(settings);
}

Mission CreateCustomMission(string path)
{
	return new MissionServer();
}
