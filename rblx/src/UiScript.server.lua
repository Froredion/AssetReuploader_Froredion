local CoreGui = game:GetService("CoreGui")
local Selection = game:GetService("Selection")
local RunService = game:GetService("RunService")
local MaterialService = game:GetService("MaterialService")
local StudioService = game:GetService("StudioService")
local GroupService = game:GetService("GroupService")
local Players = game:GetService("Players")
local UserInputService = game:GetService("UserInputService")
local ChangeHistory = game:GetService("ChangeHistoryService")
local ServerStorage = game:GetService("ServerStorage")
local HttpService = game:GetService("HttpService")
local MarketplaceService = game:GetService("MarketplaceService")
local AssetService = game:GetService("AssetService")
local SerializationService = game:GetService("SerializationService")

local Resources = script.Parent.Resources
local Components = script.Parent.Components
local Packages = script.Parent.Packages
local Modules = script.Parent.Modules

local Promise = require(Modules.Promise)
local Maid = require(Modules.Maid)
local LoadingSprites = require(Modules.Sprites)

local Fusion = require(Packages.Fusion)

local StudioComponents = Components.StudioComponents
local Slider = require(StudioComponents.Slider)
local Label = require(StudioComponents.Label)
local Background = require(StudioComponents.Background)
local Button = require(StudioComponents.Button)
local ProgressBar = require(StudioComponents.ProgressBar)
local Checkbox = require(StudioComponents.Checkbox)
local BoxBorder = require(StudioComponents.BoxBorder)
local TextInput = require(StudioComponents.TextInput)
local ScrollFrame = require(StudioComponents.ScrollFrame)
local VerticalExpandingList = require(StudioComponents.VerticalExpandingList)
local Dropdown = require(StudioComponents.Dropdown)
local ColorPicker = require(StudioComponents.ColorPicker)
local IconButton = require(StudioComponents.IconButton)
local Loading = require(StudioComponents.Loading)
local VerticalCollapsibleSection = require(StudioComponents.VerticalCollapsibleSection)

pcall(function()
	CoreGui.AssetReuploaderUI:Destroy()
end)
local CoreUI = Resources.AssetReuploaderUI:Clone()
CoreUI.Parent = CoreGui
local ViewportFrame = CoreUI.ViewportFrame

local CurrentCameraValue = Fusion.Value(workspace.CurrentCamera)
workspace:GetPropertyChangedSignal("CurrentCamera"):Connect(function()
	CurrentCameraValue:set(workspace.CurrentCamera)
end)
Fusion.Hydrate(ViewportFrame)({
	CurrentCamera = CurrentCameraValue,
})

local toolbar = plugin:CreateToolbar("Asset Reuploader")

local button = toolbar:CreateButton("Asset Reuploader", "Reupload Assets", "")
button.ClickableWhenViewportHidden = true

local bg

--[[ Plugin Save/Load]]

local SettingCache = {}

local function GetSetting(i)
	if SettingCache[i] then
		return SettingCache[i]
	else
		return plugin:GetSetting(i)
	end
end
local function SetSetting(i, v)
	plugin:SetSetting(i, v)
	SettingCache[i] = v
end

local SavedPlayerAPIKey = GetSetting("PlayerAPIKey")

local SavedGroupOwner = GetSetting("GroupOwner")

local SavedUploadAssetType = GetSetting("UploadAssetType")

-- The account the personal Open Cloud key was made on, when that isn't the account Studio is signed in to.
local SavedKeyOwnerSetting = GetSetting("KeyOwnerUserId")
local SavedKeyOwnerUserId = if type(SavedKeyOwnerSetting) == "number" and SavedKeyOwnerSetting > 0
	then SavedKeyOwnerSetting
	else nil
--

local UserId = StudioService:GetUserId()
local Username = Players:GetNameFromUserIdAsync(UserId)
local Groups = GroupService:GetGroupsAsync(UserId)

local CanUploadToGroup = Fusion.Value(#Groups > 0)

table.sort(Groups, function(a, b)
	local scoreA = a.Rank
	local scoreB = b.Rank
	if a.IsPrimary then
		scoreA += 256
	end
	if b.IsPrimary then
		scoreB += 256
	end
	return scoreA > scoreB
end)

local ReplacingImages = {
	ShirtTemplate = Fusion.Value(true),
	PantsTemplate = Fusion.Value(true),
	Texture = Fusion.Value(true),
	Image = Fusion.Value(true),
	TextureID = Fusion.Value(true),
	TextureId = Fusion.Value(true),
	ColorMap = Fusion.Value(true),
}
local ReplacingMeshes = {
	MeshId = Fusion.Value(true),
}

local ReplacingOrderImages =
	{ "ShirtTemplate", "PantsTemplate", "Texture", "Image", "TextureID", "TextureId", "ColorMap" }
local ReplacingOrderMeshes = { "MeshId" }

local UploadAssetType = Fusion.Value(SavedUploadAssetType or "Images")

local GroupOwner = Fusion.Value(SavedGroupOwner and CanUploadToGroup or false)

local SelectedGroup = Fusion.Value(Groups[1])

local KeyOwnerUserId = Fusion.Value(SavedKeyOwnerUserId)
local KeyOwnerName = Fusion.Value(nil)

local ID = Fusion.Computed(function()
	if GroupOwner:get() and SelectedGroup:get() then
		return SelectedGroup:get().Id
	elseif KeyOwnerUserId:get() and UploadAssetType:get() ~= "Animations" then
		-- Images and meshes upload with the Open Cloud key, so Roblox only takes them as the key's account.
		-- Animations upload with Studio's own sign-in, so they stay on Studio's account.
		return KeyOwnerUserId:get()
	else
		return UserId
	end
end)

local API_Key = Fusion.Value("")

local OnlyUnderSelection = Fusion.Value(true)
local SelectAssetsAfterSearch = Fusion.Value(true)
local CreateBackup = Fusion.Value(false)
local UseInstanceNames = Fusion.Value(true)

local Searching = Fusion.Value(false)

local SearchMaid = Maid.new()
local SearchPromise
local FoundInstances = Fusion.Value({})
local NumSkippedInstances = Fusion.Value(0)
local NumReusedInstances = Fusion.Value(0) -- replaced from the saved map, no upload needed
local NumUncheckedInstances = Fusion.Value(0) -- GetProductInfo kept failing (rate limit)
local RanSearch = Fusion.Value(false)

--[[ Reupload map: remembers old asset id -> new asset id per creator, so an asset is never
	uploaded twice across runs. Without it, every run that misses some instances of an asset
	(e.g. rate-limited lookups) uploads that asset again under another id. ]]
local function GetReuploadMapKey()
	local creatorType = if GroupOwner:get() then "Group" else "User"
	return `ReuploadMap_{creatorType}_{ID:get()}_{UploadAssetType:get()}`
end

local function LoadReuploadMap()
	return GetSetting(GetReuploadMapKey()) or {}
end

local function SaveReuploadMap(map)
	SetSetting(GetReuploadMapKey(), map)
end

-- GetProductInfo throttles on big searches; retry with backoff instead of silently skipping
local function GetProductInfoWithRetry(assetId)
	local delay = 0.5
	for attempt = 1, 6 do
		local success, info = pcall(function()
			return MarketplaceService:GetProductInfo(assetId)
		end)
		if success and info then
			return info
		end
		if attempt < 6 then
			task.wait(delay)
			delay = math.min(delay * 2, 8)
		end
	end
	return nil
end
local SelectingGroup = Fusion.Value(false)

local NotSelectingGroup = Fusion.Computed(function()
	return not SelectingGroup:get()
end)
local NumSelected = Fusion.Value(#Selection:Get())

Selection.SelectionChanged:Connect(function()
	NumSelected:set(#Selection:get())
end)

local CanSearch = Fusion.Computed(function()
	if OnlyUnderSelection:get() then
		-- Any number of selected instances works now; just need at least one
		if NumSelected:get() == 0 then
			return false
		end
	end
	return true
end)
local ValidIDAndAPIKey = Fusion.Computed(function()
	return tonumber(ID:get()) ~= nil and (API_Key:get():match("%S") or UploadAssetType:get() == "Animations")
end)

--[[ Open Cloud key made by the local server with Studio's own sign-in (POST /api-key), so nobody makes one on the
     Creator Dashboard and pastes it: the account's own key, or the selected group's. ]]
local MakingKey = Fusion.Value(false)
local KeyStatus = Fusion.Value("")
local KeyStatusIsError = Fusion.Value(false)

-- A group's key is saved per group (GroupAPIKey_<id>). GroupAPIKey, one for every group, is what older versions saved:
-- still read for a group with no key of its own, never written.
local function SavedGroupKey(group)
	return (group and GetSetting(`GroupAPIKey_{group.Id}`)) or GetSetting("GroupAPIKey")
end

-- Makes a key for the owner uploads go to now, saves it and puts it in the key box. Yields; answers whether it did.
local function MakeApiKey()
	if MakingKey:get() then
		return false
	end
	local group = if GroupOwner:get() then SelectedGroup:get() else nil
	local forName = if group then group.Name else Username
	MakingKey:set(true)
	KeyStatusIsError:set(false)
	KeyStatus:set(`Making a key for {forName}...`)

	local ok, response = pcall(function()
		return HttpService:RequestAsync({
			Url = "http://localhost:3000/api-key",
			Method = "POST",
			-- A web page can't send this header to localhost without the server's leave, which it never gives.
			Headers = { ["Content-Type"] = "application/json", ["X-Asset-Reuploader"] = "plugin" },
			Body = HttpService:JSONEncode({
				userId = UserId,
				groupId = if group then group.Id else nil,
				groupName = if group then group.Name else nil,
			}),
		})
	end)
	MakingKey:set(false)

	local function fail(message)
		KeyStatusIsError:set(true)
		KeyStatus:set(message)
		return false
	end
	if not ok then
		return fail("Couldn't reach the Asset Reuploader server: start AssetReuploader.exe, then try again.")
	end
	local decoded, data = pcall(HttpService.JSONDecode, HttpService, response.Body)
	if not decoded or type(data) ~= "table" then
		return fail(`The server answered {response.StatusCode} with no key.`)
	end
	if not response.Success or type(data.apiKey) ~= "string" then
		return fail(data.error or `The server answered {response.StatusCode} with no key.`)
	end

	if group then
		SetSetting(`GroupAPIKey_{group.Id}`, data.apiKey)
	else
		SetSetting("PlayerAPIKey", data.apiKey)
		-- The key is Studio's own account's now, so uploads go there.
		KeyOwnerUserId:set(nil)
	end
	-- Only into the box when it still shows that owner's key (the group may have been changed meanwhile).
	local nowGroup = if GroupOwner:get() then SelectedGroup:get() else nil
	if nowGroup == group then
		API_Key:set(data.apiKey)
		if ApiKeyBox then
			ApiKeyBox.Text = data.apiKey
		end
	end
	KeyStatus:set(`Made a key for {forName} ({data.keyName}).`)
	return true
end

local ProgressString = Fusion.Value("")

local function RunSearch()
	if SearchPromise then
		SearchMaid:Cleanup()
	end

	SearchMaid:Add(function()
		if SearchPromise then
			SearchPromise:cancel()
			Searching:set(nil)
		end
	end)

	SearchPromise = Promise.new(function(resolve, reject)
		local currentFound = 0

		-- Search under every selected instance, not only the first one
		local open = if OnlyUnderSelection:get() then table.clone(Selection:Get()) else { game }

		local list = {}
		local NumSkipped = 0
		local NumReused = 0
		local NumUnchecked = 0
		local reuseMap = LoadReuploadMap()
		local infoCache = {} -- [assetId] = productInfo or false; one lookup per asset id per search
		local assetTypeAnimation = UploadAssetType:get() == "Animations"

		local replacing = if UploadAssetType:get() == "Meshes" then ReplacingMeshes else ReplacingImages

		local function run(checkingInstance)
			local foundID
			local foundProperty

			if assetTypeAnimation then
				if checkingInstance:IsA("Animation") then
					foundProperty = "AnimationId"
					foundID = checkingInstance.AnimationId
				end
			else
				-- Explicit ParticleEmitter support
				if checkingInstance:IsA("ParticleEmitter") and ReplacingImages.Texture:get() then
					local success, texture = pcall(function()
						return checkingInstance.Texture
					end)
					if success and texture then
						foundProperty = "Texture"
						foundID = texture
					end
				end

				if not foundID then
					for property, fusionVal in replacing do
						if not fusionVal:get() then
							continue
						end

						local flagged = {}

						if checkingInstance:FindFirstChild(property) then
							for i, child in checkingInstance:GetChildren() do
								if child.Name == property then
									child.Name = "Temp"
									table.insert(flagged, child)
								end
							end
						end

						local success, id = pcall(function()
							return checkingInstance[property]
						end)

						for i, child in flagged do
							child.Name = property
						end

						if success then
							foundID = id
							foundProperty = property
							break
						end
					end
				end
			end

			if foundID then
				if foundID:match("%S") then
					local ValidID = false

					local idNumber = foundID:match("%d+")

					-- Already reuploaded in an earlier run: point at that copy instead of uploading again.
					-- (MeshPart.MeshId can't be written directly, so meshes still go through the normal path.)
					local mappedId = idNumber and reuseMap[idNumber]
					if mappedId and not (checkingInstance:IsA("MeshPart") and foundProperty == "MeshId") then
						local applied = pcall(function()
							checkingInstance[foundProperty] = mappedId
						end)
						if applied then
							NumReused += 1
							return
						end
					end

					if idNumber then
						idNumber = tonumber(idNumber)

						local productInfo = infoCache[idNumber]
						if productInfo == nil then
							productInfo = GetProductInfoWithRetry(idNumber) or false
							infoCache[idNumber] = productInfo
						end
						if not productInfo then
							NumUnchecked += 1
							warn(`AssetReuploader: couldn't look up {foundID} on {checkingInstance:GetFullName()}, search again later`)
						end
						if productInfo then
							local creatorID = productInfo.Creator.CreatorTargetId
							local creatorType = productInfo.Creator.CreatorType

							local ownerID = tonumber(ID:get())

							local creatorTypeMatches = (GroupOwner:get() and creatorType == "Group")
								or (not GroupOwner:get() and creatorType == "User")
							local creatorMatches = creatorTypeMatches and creatorID == ownerID

							currentFound += 1
							ProgressString:set(`Searching... ({currentFound} instances found)`)

							if creatorMatches or not ownerID then
								ValidID = false
								NumSkipped += 1
							else
								ValidID = true
							end
						end
					end

					if ValidID then
						table.insert(list, {
							instance = checkingInstance,
							property = foundProperty,
							id = foundID,
						})
					end
				end
			end
		end

		local t0 = os.clock()

		local runDuration = 200e-3 -- before yielding
		local runUntil = os.clock() + runDuration

		while next(open) do
			local popped = table.remove(open)
			if popped then
				run(popped)
				for i, child in popped:GetChildren() do
					table.insert(open, child)
				end
			else
				break
			end
			if os.clock() > runUntil then
				task.wait()
				runUntil = os.clock() + runDuration
			end
		end
		resolve(list, NumSkipped, NumReused, NumUnchecked)
	end)
	Searching:set(SearchPromise)
	SearchPromise:andThen(function(list, numSkipped, numReused, numUnchecked)
		FoundInstances:set(list)
		NumSkippedInstances:set(numSkipped)
		NumReusedInstances:set(numReused or 0)
		NumUncheckedInstances:set(numUnchecked or 0)
		RanSearch:set(true)
		Searching:set(nil)

		if SelectAssetsAfterSearch:get() then
			local sel = {}
			for i, v in list do
				table.insert(sel, v.instance)
			end
			Selection:Set(sel)
		end
	end)
end

local function CreateBackupFolder(foundInstances)
	-- Find the top folder that contains all found instances
	if #foundInstances == 0 then
		return nil
	end

	-- Start with the first instance and find its top-level ancestor
	local firstInstance = foundInstances[1].instance
	local topFolder = nil

	-- Find the highest ancestor under game that's a folder or model
	local current = firstInstance
	while current and current.Parent do
		if current.Parent == game or current.Parent:IsA("DataModel") then
			-- We've reached a top-level service
			-- Now find the first folder/model child
			local checkParent = firstInstance
			while checkParent and checkParent.Parent ~= current do
				if checkParent.Parent == current then
					topFolder = checkParent
					break
				end
				checkParent = checkParent.Parent
			end
			break
		end
		if current.Parent and (current.Parent:IsA("Folder") or current.Parent:IsA("Model")) then
			topFolder = current.Parent
		end
		current = current.Parent
	end

	-- If we still haven't found a suitable folder, use the first non-service ancestor
	if not topFolder then
		current = firstInstance
		while current and current.Parent do
			local parent = current.Parent
			if parent == game or parent:IsA("DataModel") or parent:IsA("ServiceProvider") then
				topFolder = current
				break
			end
			current = parent
		end
	end

	if not topFolder then
		warn("Could not find top folder to backup")
		return nil
	end

	-- Create a backup with timestamp
	local timestamp = os.date("%Y%m%d_%H%M%S")
	local backupName = topFolder.Name .. "_Backup_" .. timestamp

	local backup = topFolder:Clone()
	backup.Name = backupName
	backup.Parent = topFolder.Parent

	print("Created backup:", backup:GetFullName())
	return backup
end

local ServerPromise
local ServerRunning = Fusion.Value(false)

local NotRunning = Fusion.Computed(function()
	return not ServerRunning:get() and not Searching:get()
end)

local function RunServer(params)
	if ServerRunning:get() then
		return
	end

	ProgressString:set("Connecting...")

	RanSearch:set(false)

	-- Store these in outer scope so they're accessible in the :andThen callback
	local instanceToKeyMap = params.instanceToKeyMap

	local ServerPromise = Promise.new(function(resolve, reject)
		local assetIDs = params.assetIDs
		local CreatorID = params.CreatorID
		local APIKey = params.APIKey
		local assetNames = params.assetNames -- New: mapping of asset IDs to names
		local UploadUnderGroup = (GroupOwner:get() ~= false)

		-- 1) Tell the Node server to start the upload job
		local uploadData = {
			assetIDs = assetIDs,
			creatorID = CreatorID,
			isGroup = UploadUnderGroup,
			apiKey = APIKey,
			uploadType = UploadAssetType:get(), -- Either "Animations", "Meshes", or "Images"
			cookie = nil, -- Can provide your own if rbx-cookie doesnt work I guess?
		}

		-- Add asset names if provided
		if assetNames then
			uploadData.assetNames = assetNames
		end

		local success, response = pcall(function()
			return HttpService:PostAsync(
				"http://localhost:3000/upload",
				HttpService:JSONEncode(uploadData),
				Enum.HttpContentType.ApplicationJson,
				false
			)
		end)

		if not success then
			reject("Failed to start server job: " .. tostring(response))
			return
		end

		local data
		success, data = pcall(function()
			return HttpService:JSONDecode(response)
		end)
		if not success or not data then
			reject("Invalid JSON response from local Node server.")
			return
		end

		if data.error then
			reject(data.error)
			return
		end

		local jobId = data.jobId
		if not jobId then
			reject("No jobId returned from server.")
			return
		end

		-- 2) Poll for progress every second until 'finished == true'
		local finished = false
		local resultsCount = 0
		local chunkSize = 50
		local finalMessage
		local totalAssets
		local moderatedCount = 0
		local failProgressAmt = 0

		while not finished do
			local getProgressSuccess, progressResult = pcall(function()
				return HttpService:GetAsync("http://localhost:3000/progress?jobId=" .. jobId)
			end)

			if getProgressSuccess then
				local progressData
				local decodeSuccess
				decodeSuccess, progressData = pcall(function()
					return HttpService:JSONDecode(progressResult)
				end)

				if decodeSuccess and progressData then
					if progressData.message then
						ProgressString:set(progressData.message)
					end
					totalAssets = progressData.total

					if progressData.finished then
						finished = true
						finalMessage = progressData.message
						resultsCount = progressData.resultsCount or 0
						moderatedCount = progressData.moderatedCount or 0
						chunkSize = progressData.chunkSize or 50
					end
				end
			else
				warn("Failed to fetch progress:", progressResult)
				failProgressAmt += 1
				if failProgressAmt == 5 then
					reject("Failed to fetch progress. Some error occured")
				end
			end

			if not finished then
				task.wait(1) -- Wait a bit before polling again
			end
		end

		-- 3) Check finalMessage for "Error:"
		if finalMessage and finalMessage:sub(1, 6) == "Error:" then
			-- The Node script signaled an error
			reject(finalMessage)
			return
		end

		-- 4) Now we fetch two lists:
		--    A) Approved results from /chunks
		--    B) Moderated results from /moderated

		local finalResults = {}
		if resultsCount > 0 then
			local offset = 0
			while offset < resultsCount do
				local count = chunkSize
				local chunkUrl = ("http://localhost:3000/chunks?jobId=%s&offset=%d&count=%d"):format(
					jobId,
					offset,
					count
				)

				local chunkSuccess, chunkResponseStr = pcall(function()
					return HttpService:GetAsync(chunkUrl)
				end)
				if not chunkSuccess then
					reject("Failed to fetch chunk at offset " .. offset .. ": " .. tostring(chunkResponseStr))
					return
				end

				local chunkData
				local decodeSuccess, chunkDecoded = pcall(function()
					return HttpService:JSONDecode(chunkResponseStr)
				end)
				if not decodeSuccess or not chunkDecoded then
					reject("Failed to decode chunk data at offset " .. offset)
					return
				end
				chunkData = chunkDecoded

				if chunkData.error then
					reject("Chunk endpoint error: " .. tostring(chunkData.error))
					return
				end

				for _, item in chunkData.data do
					table.insert(finalResults, item)
				end

				if not chunkData.hasMore then
					break
				end

				offset += count
			end
		end

		-- Also fetch 'moderated' assets
		local finalModerated = {}
		if moderatedCount > 0 then
			local offset = 0
			while offset < moderatedCount do
				local count = chunkSize
				local modUrl = ("http://localhost:3000/moderated?jobId=%s&offset=%d&count=%d"):format(
					jobId,
					offset,
					count
				)

				local modSuccess, modResponseStr = pcall(function()
					return HttpService:GetAsync(modUrl)
				end)
				if not modSuccess then
					reject("Failed to fetch moderated chunk offset " .. offset .. ": " .. tostring(modResponseStr))
					return
				end

				local modData
				local decodeSuccess, modDecoded = pcall(function()
					return HttpService:JSONDecode(modResponseStr)
				end)
				if not decodeSuccess or not modDecoded then
					reject("Failed to decode moderated data offset " .. offset)
					return
				end
				modData = modDecoded

				if modData.error then
					reject("Moderated endpoint error: " .. tostring(modData.error))
					return
				end

				for _, item in modData.data do
					table.insert(finalModerated, item)
				end

				if not modData.hasMore then
					break
				end

				offset += count
			end
		end

		print("All chunks retrieved. Approved results: " .. #finalResults .. ", moderated: " .. #finalModerated)

		-- 5) Resolve with both lists
		resolve({
			approved = finalResults,
			moderated = finalModerated,
		})
	end)

	ServerPromise:andThen(function(resultTables)
		print("RunServer completed successfully!")
		task.wait(0.5)
		if resultTables then
			-- "resultTables" has { approved = [...], moderated = [...] }

			-- A) Replace IDs in the game with the approved ones
			local approvedMap = {}
			local reuseMap = LoadReuploadMap()
			for _, entry in resultTables.approved do
				approvedMap[entry.oldId] = entry.newId
				-- Remember old -> new so later runs reuse this upload ("123#4" unique keys -> "123")
				local oldNumber = tostring(entry.oldId):match("%d+")
				if oldNumber and entry.newId then
					reuseMap[oldNumber] = entry.newId
				end
			end
			SaveReuploadMap(reuseMap)

			local replaceCount = 0
			local foundInstances = FoundInstances:get()

			for _, instEntry in foundInstances do
				local id = instEntry.id
				local instance = instEntry.instance
				local property = instEntry.property

				-- Determine which key to use for lookup
				local lookupKey = id
				if instanceToKeyMap and instanceToKeyMap[instance] then
					lookupKey = instanceToKeyMap[instance]
				end

				local newId = approvedMap[lookupKey]
				if newId then
					if instance:IsA("MeshPart") and UploadAssetType:get() == "Meshes" then
						--[[ Cant write MeshId for meshparts, use SerializationService ]]
						local originalSize = instance.Size
						local originalTextureID = instance.TextureID

						-- Serialize, swap MeshId URL, deserialize
						local buf = SerializationService:SerializeInstancesAsync({instance})
						local data = buffer.tostring(buf)
						local oldNum = tostring(id:match("%d+"))
						local newNum = tostring(newId:match("%d+"))

						-- Pad shorter number so binary length stays the same
						if #newNum < #oldNum then
							newNum = string.rep("0", #oldNum - #newNum) .. newNum
						elseif #newNum > #oldNum then
							oldNum = string.rep("0", #newNum - #oldNum) .. oldNum
						end

						data = data:gsub(oldNum, newNum)
						local newBuf = buffer.fromstring(data)

						local deserializeSuccess, deserialized = pcall(function()
							return SerializationService:DeserializeInstancesAsync(newBuf)
						end)

						if deserializeSuccess and deserialized and deserialized[1] then
							instance:ApplyMesh(deserialized[1])
							deserialized[1]:Destroy()
						else
							warn("SerializationService mesh swap failed, using CreateMeshPartAsync:", deserialized)
							local clone = AssetService:CreateMeshPartAsync(newId, {
								CollisionFidelity = instance.CollisionFidelity,
								RenderFidelity = instance.RenderFidelity,
							})
							instance:ApplyMesh(clone)
						end

						instance.Size = originalSize
						instance.TextureID = originalTextureID
					else
						instance[property] = newId
					end

					print(`Replaced {property} of {instance} from {id} to {newId}`)
					replaceCount += 1
				end
			end

			ProgressString:set(`Replaced {replaceCount} asset IDs`)

			if #resultTables.moderated > 0 then
				-- B) Let us deal with moderated assets:

				local folder = Instance.new("Folder", workspace)
				folder.Name = "ImageReuploader_ModeratedAssets"

				for _, modItem in resultTables.moderated do
					local decal = Instance.new("Decal", folder)
					decal.Texture = modItem.oldId
					decal.Name = modItem.oldId
				end

				Selection:Set({ folder })
			end
		end
	end)
		:catch(function(err)
			if err:match("ConnectFail") then
				ProgressString:set("Couldn't connect")
			else
				ProgressString:set("Encountered an error. See output for details")
			end
			warn("AssetUploader encountered an error:", err)
		end)
		:finally(function()
			task.wait(5)
			ProgressString:set("")
			ServerRunning:set(false)
			FoundInstances:set({})
		end)

	ServerRunning:set(ServerPromise)
end

if GroupOwner:get() then
	local groupKey = SavedGroupKey(SelectedGroup:get())
	if groupKey then
		API_Key:set(groupKey)
	end
else
	if SavedPlayerAPIKey then
		API_Key:set(SavedPlayerAPIKey)
	end
end

Fusion.Observer(UploadAssetType):onChange(function()
	SetSetting("UploadAssetType", UploadAssetType:get())
end)
Fusion.Observer(GroupOwner):onChange(function()
	local newAPIKey = ""
	local newID = ""

	local isGroupOwner = GroupOwner:get()

	FoundInstances:set({})
	RanSearch:set(false)

	if isGroupOwner then
		local groupAPI = SavedGroupKey(SelectedGroup:get())
		if groupAPI then
			newAPIKey = groupAPI
		end
	else
		local playerAPI = GetSetting("PlayerAPIKey")
		if playerAPI then
			newAPIKey = playerAPI
		end
	end

	API_Key:set(newAPIKey)
	ApiKeyBox.Text = newAPIKey
	KeyStatus:set("")
	SetSetting("GroupOwner", GroupOwner:get())
end)
Fusion.Observer(SelectedGroup):onChange(function()
	-- Each group has its own key.
	if not GroupOwner:get() then
		return
	end
	FoundInstances:set({})
	RanSearch:set(false)
	KeyStatus:set("")
	local groupKey = SavedGroupKey(SelectedGroup:get()) or ""
	API_Key:set(groupKey)
	ApiKeyBox.Text = groupKey
end)
Fusion.Observer(API_Key):onChange(function()
	local apiKey = API_Key:get()
	if GroupOwner:get() then
		local group = SelectedGroup:get()
		if group then
			SetSetting(`GroupAPIKey_{group.Id}`, apiKey)
		end
	else
		SetSetting("PlayerAPIKey", apiKey)
	end
end)

local function RefreshKeyOwnerName()
	local ownerId = KeyOwnerUserId:get()
	KeyOwnerName:set(nil)
	if ownerId then
		task.spawn(function()
			local ok, name = pcall(Players.GetNameFromUserIdAsync, Players, ownerId)
			if ok and KeyOwnerUserId:get() == ownerId then
				KeyOwnerName:set(name)
			end
		end)
	end
end
RefreshKeyOwnerName()
Fusion.Observer(KeyOwnerUserId):onChange(function()
	-- false, not nil, so the saved setting is cleared rather than left as it was
	SetSetting("KeyOwnerUserId", KeyOwnerUserId:get() or false)
	-- A search's "already ours" checks were made against the old account
	FoundInstances:set({})
	RanSearch:set(false)
	RefreshKeyOwnerName()
end)

local LoadingIcon = nil

local function CreateFusionUi(widget)
	local scrollingFrame = Resources.ScrollingFrame:Clone()

	Fusion.Hydrate(scrollingFrame)({
		Position = Fusion.Computed(function()
			if SelectingGroup:get() then
				return UDim2.new(0, 0, 0, 20)
			else
				return UDim2.new(0, 0, 0, 0)
			end
		end),
		Size = Fusion.Computed(function()
			if SelectingGroup:get() then
				return UDim2.new(1, 0, 1, -50)
			else
				return UDim2.new(1, 0, 1, 0)
			end
		end),
	})
	scrollingFrame.Parent = widget

	bg = VerticalExpandingList({
		Parent = scrollingFrame,
		Position = UDim2.fromScale(0, 0),
		Size = UDim2.fromScale(1, 1),
		ZIndex = 0,
		Visible = NotSelectingGroup,
	})
	bg.UIStroke:Destroy()

	local GroupSelectionBackground = Background({
		Parent = scrollingFrame,
		Position = UDim2.fromScale(0, 0),
		Size = UDim2.fromScale(1, 1),
		ZIndex = 0,
		BackgroundTransparency = 0,
		Visible = SelectingGroup,
	})

	local UploadUnderLabel = Label({
		Parent = widget,
		Text = "Upload Under",
		Position = UDim2.new(0, 5, 0, 0),
		TextXAlignment = "Left",
		Visible = SelectingGroup,
	})

	Resources.UIListLayout:Clone().Parent = GroupSelectionBackground

	for i = 1, #Groups do
		local groupEntry = Groups[i]
		local template = Resources.GroupEntry:Clone()

		template.TextLabel.TextColor3 = if settings().Studio.Theme.Name == "Dark"
			then Color3.new(1, 1, 1)
			else Color3.new(0, 0, 0)
		template.TextLabel.Text = groupEntry.Name
		template.Icon.Image = groupEntry.EmblemUrl

		template.MouseEnter:Connect(function()
			template.TextLabel.TextTransparency = 0
			template.Icon.ImageTransparency = 0
		end)
		template.MouseLeave:Connect(function()
			template.TextLabel.TextTransparency = 0.5
			template.Icon.ImageTransparency = 0.5
		end)
		template.MouseButton1Click:Connect(function()
			SelectedGroup:set(groupEntry)
			SelectingGroup:set(nil)
		end)
		template.Parent = GroupSelectionBackground
	end

	local UIList = Resources.UIListLayout:Clone()
	UIList.Parent = bg
	local Padding = Resources.UIPadding:Clone()
	Padding.Parent = bg

	local UploadSettings = VerticalCollapsibleSection({
		Parent = bg,
		Text = "Upload Settings",
	})
	local UploadSettingsList = VerticalExpandingList({
		Parent = UploadSettings,
		Padding = UDim.new(0, 7),
		BackgroundTransparency = 1,
		[Fusion.Children] = {
			Fusion.New("UIPadding")({
				PaddingLeft = UDim.new(0, 10),
				PaddingTop = UDim.new(0, 2),
			}),
		},
	})

	local OwnerBox = Checkbox({
		Parent = UploadSettingsList,
		Value = GroupOwner,
		Text = "Upload To Group",
		Enabled = NotRunning,
		Visible = CanUploadToGroup,
	})

	local GroupDisplay = Resources.GroupDisplay:Clone()
	GroupDisplay.Parent = UploadSettingsList
	Fusion.Hydrate(GroupDisplay)({
		Visible = Fusion.Computed(function()
			return GroupOwner:get()
		end),
	})
	local GroupDisplayLabel = GroupDisplay.TextLabel
	local GroupDisplayIcon = GroupDisplay.Icon
	Fusion.Hydrate(GroupDisplayLabel)({
		Text = Fusion.Computed(function()
			-- An account in no group has no selected group; the label stays hidden then, but needs a string.
			local selectedGroup = SelectedGroup:get()
			return if selectedGroup then selectedGroup.Name else ""
		end),
		TextTransparency = Fusion.Computed(function()
			if NotRunning:get() then
				return 0
			else
				return 0.5
			end
		end),
	})
	Fusion.Hydrate(GroupDisplayIcon)({
		Image = Fusion.Computed(function()
			local selectedGroup = SelectedGroup:get()
			return if selectedGroup then selectedGroup.EmblemUrl else ""
		end),
		ImageTransparency = Fusion.Computed(function()
			if NotRunning:get() then
				return 0
			else
				return 0.5
			end
		end),
	})

	local SelectGroup = Button({
		Parent = UploadSettingsList,
		Text = "Select Group",
		Size = UDim2.fromOffset(75, 20),
		Activated = function()
			SelectingGroup:set(true)
		end,
		Visible = Fusion.Computed(function()
			return NotRunning:get() and GroupOwner:get()
		end),
	})

	local ApiKeyLabel = Label({
		Parent = UploadSettingsList,
		Text = Fusion.Computed(function()
			if GroupOwner:get() and SelectedGroup:get() then
				return "API Key for " .. SelectedGroup:get().Name
			elseif KeyOwnerUserId:get() then
				return "API Key for " .. (KeyOwnerName:get() or tostring(KeyOwnerUserId:get()))
			else
				return "API Key for " .. Username
			end
		end),
		Size = UDim2.fromOffset(200, 20),
		TextXAlignment = "Left",
		Enabled = NotRunning,
		Visible = Fusion.Computed(function()
			return UploadAssetType:get() ~= "Animations"
		end),
	})

	ApiKeyBox = TextInput({
		Parent = UploadSettingsList,
		Size = UDim2.fromOffset(200, 20),
		PlaceholderText = "OpenCloud API Key",
		Text = API_Key,
		Enabled = NotRunning,
		[Fusion.Children] = {
			Fusion.New("UIPadding")({
				PaddingLeft = UDim.new(0, 10),
			}),
		},
		Visible = Fusion.Computed(function()
			return UploadAssetType:get() ~= "Animations"
		end),
	})
	ApiKeyBox.FocusLost:Connect(function()
		if not ApiKeyBox.Text:match("%S") then
			ApiKeyBox.Text = ""
			API_Key:set("")
		else
			API_Key:set(ApiKeyBox.Text)
		end
	end)

	-- Makes the key with Studio's sign-in through the local server: no Creator Dashboard, nothing to paste.
	local MakeKeyButton = Button({
		Parent = UploadSettingsList,
		Text = Fusion.Computed(function()
			if MakingKey:get() then
				return "Making..."
			end
			return if API_Key:get():match("%S") then "New key" else "Make key"
		end),
		Size = UDim2.fromOffset(75, 20),
		Activated = function()
			task.spawn(MakeApiKey)
		end,
		Enabled = Fusion.Computed(function()
			return NotRunning:get() and not MakingKey:get() and (not GroupOwner:get() or SelectedGroup:get() ~= nil)
		end),
		Visible = Fusion.Computed(function()
			return UploadAssetType:get() ~= "Animations"
		end),
	})

	local MakeKeyStatus = Label({
		Parent = UploadSettingsList,
		Text = KeyStatus,
		Size = UDim2.fromOffset(200, 0),
		AutomaticSize = Enum.AutomaticSize.Y,
		TextWrapped = true,
		TextXAlignment = "Left",
		TextColorStyle = Fusion.Computed(function()
			return if KeyStatusIsError:get() then Enum.StudioStyleGuideColor.ErrorText else Enum.StudioStyleGuideColor.SubText
		end),
		Visible = Fusion.Computed(function()
			return UploadAssetType:get() ~= "Animations" and KeyStatus:get() ~= ""
		end),
	})

	-- Only for a personal key made on another account: images and meshes then upload as that account
	local KeyOwnerVisible = Fusion.Computed(function()
		return UploadAssetType:get() ~= "Animations" and not GroupOwner:get()
	end)

	local KeyOwnerLabel = Label({
		Parent = UploadSettingsList,
		Text = "Key's account user ID (blank: " .. Username .. ")",
		Size = UDim2.fromOffset(200, 20),
		TextXAlignment = "Left",
		Enabled = NotRunning,
		Visible = KeyOwnerVisible,
	})

	local KeyOwnerBox = TextInput({
		Parent = UploadSettingsList,
		Size = UDim2.fromOffset(200, 20),
		PlaceholderText = "User ID the key was made on",
		Text = if SavedKeyOwnerUserId then tostring(SavedKeyOwnerUserId) else "",
		Enabled = NotRunning,
		[Fusion.Children] = {
			Fusion.New("UIPadding")({
				PaddingLeft = UDim.new(0, 10),
			}),
		},
		Visible = KeyOwnerVisible,
	})
	-- Cleared when a key of Studio's own account is made.
	Fusion.Observer(KeyOwnerUserId):onChange(function()
		local ownerId = KeyOwnerUserId:get()
		KeyOwnerBox.Text = if ownerId then tostring(ownerId) else ""
	end)
	KeyOwnerBox.FocusLost:Connect(function()
		local ownerId = tonumber(KeyOwnerBox.Text:match("^%s*(%d+)%s*$"))
		if ownerId == UserId or ownerId == 0 then
			ownerId = nil
		end
		KeyOwnerBox.Text = if ownerId then tostring(ownerId) else ""
		if KeyOwnerUserId:get() ~= ownerId then
			KeyOwnerUserId:set(ownerId)
		end
	end)

	local SearchSettings = VerticalCollapsibleSection({
		Parent = bg,
		Text = "Search Settings",
	})

	local SearchSettingsList = VerticalExpandingList({
		Parent = SearchSettings,
		Padding = UDim.new(0, 7),
		BackgroundTransparency = 1,
		[Fusion.Children] = {
			Fusion.New("UIPadding")({
				PaddingLeft = UDim.new(0, 10),
				PaddingTop = UDim.new(0, 2),
			}),
		},
	})

	local UnderSelectionBox = Checkbox({
		Parent = SearchSettingsList,
		Text = "Under Selection",
		Value = OnlyUnderSelection,
		Enabled = NotRunning,
	})
	local SelectAssets = Checkbox({
		Parent = SearchSettingsList,
		Text = "Select Assets",
		Value = SelectAssetsAfterSearch,
		Enabled = NotRunning,
	})
	local CreateBackupBox = Checkbox({
		Parent = SearchSettingsList,
		Text = "Create Backup",
		Value = CreateBackup,
		Enabled = NotRunning,
	})
	local UseInstanceNamesBox = Checkbox({
		Parent = SearchSettingsList,
		Text = "Use Instance Names",
		Value = UseInstanceNames,
		Enabled = NotRunning,
	})

	local AssetType = Dropdown({
		Parent = UploadSettingsList,
		Value = UploadAssetType,
		Size = UDim2.fromOffset(100, 25),
		Options = { "Images", "Meshes", "Animations" },
		Enabled = NotRunning,
	})

	local SearchContent = VerticalCollapsibleSection({
		Parent = bg,
		Text = "Search Content",
		Visible = Fusion.Computed(function()
			return UploadAssetType:get() == "Images" or UploadAssetType:get() == "Meshes"
		end),
	})
	local SearchContentList = VerticalExpandingList({
		Parent = SearchContent,
		Padding = UDim.new(0, 7),
		BackgroundTransparency = 1,
		[Fusion.Children] = {
			Fusion.New("UIPadding")({
				PaddingLeft = UDim.new(0, 10),
				PaddingTop = UDim.new(0, 2),
			}),
		},
	})

	for i, name in ReplacingOrderImages do
		local fusionVal = ReplacingImages[name]
		local checkBox = Checkbox({
			Parent = SearchContentList,
			Text = name,
			Value = fusionVal,
			Enabled = NotRunning,
			Visible = Fusion.Computed(function()
				return UploadAssetType:get() == "Images"
			end),
		})
	end
	for i, name in ReplacingOrderMeshes do
		local fusionVal = ReplacingMeshes[name]
		local checkBox = Checkbox({
			Parent = SearchContentList,
			Text = name,
			Value = fusionVal,
			Enabled = NotRunning,
			Visible = Fusion.Computed(function()
				return UploadAssetType:get() == "Meshes"
			end),
		})
	end

	local SearchButton = Button({
		Parent = bg,
		Text = "Search",
		Size = UDim2.fromOffset(75, 20),
		Activated = function()
			-- No key yet for images or meshes: make one first, then search.
			if UploadAssetType:get() ~= "Animations" and not API_Key:get():match("%S") then
				task.spawn(function()
					if MakeApiKey() then
						RunSearch()
					end
				end)
				return
			end
			RunSearch()
		end,
		Visible = NotRunning,
		Enabled = Fusion.Computed(function()
			if MakingKey:get() or not CanSearch:get() then
				return false
			end
			if ValidIDAndAPIKey:get() then
				return true
			end
			-- Without a key Search makes one, for the account or a selected group.
			return tonumber(ID:get()) ~= nil and (not GroupOwner:get() or SelectedGroup:get() ~= nil)
		end),
	})

	local SearchInfo = Label({
		Parent = bg,
		Text = Fusion.Computed(function()
			local list = FoundInstances:get()
			if not RanSearch:get() then
				return ""
			end
			return string.format("%.0f instance(s) found", #list)
		end),
		Size = UDim2.fromOffset(200, 10),
		TextXAlignment = "Left",
		Visible = Fusion.Computed(function()
			if not NotRunning:get() then
				return false
			end
			if not RanSearch:get() then
				return false
			end
			return true
		end),
	})
	local SearchInfoSkipped = Label({
		Parent = bg,
		Text = Fusion.Computed(function()
			local numSkipped = NumSkippedInstances:get()
			if numSkipped == 0 and NumReusedInstances:get() == 0 and NumUncheckedInstances:get() == 0 then
				return ""
			end
			local creatorType = if GroupOwner:get() then "Group" else "User"
			local text = `{numSkipped} instances were skipped(Already owned by this {creatorType})`
			if NumReusedInstances:get() > 0 then
				text ..= `, {NumReusedInstances:get()} pointed at earlier reuploads`
			end
			if NumUncheckedInstances:get() > 0 then
				text ..= `, {NumUncheckedInstances:get()} couldn't be checked (search again)`
			end
			return text
		end),
		Size = UDim2.fromOffset(200, 10),
		TextColor3 = Color3.new(0.890196, 0.745098, 0.458824),
		TextXAlignment = "Left",
		Visible = Fusion.Computed(function()
			if not NotRunning:get() then
				return false
			end
			if not RanSearch:get() then
				return false
			end
			if NumSkippedInstances:get() == 0 and NumReusedInstances:get() == 0 and NumUncheckedInstances:get() == 0 then
				return false
			end
			return true
		end),
	})
	local RunButton = Button({
		Parent = bg,
		Text = "Run",
		Size = UDim2.fromOffset(75, 20),
		Activated = function()
			local foundInstances = FoundInstances:get()
			if #foundInstances > 0 then
				-- Create backup if enabled
				if CreateBackup:get() then
					local backup = CreateBackupFolder(foundInstances)
					if backup then
						print("Backup created successfully: " .. backup:GetFullName())
					else
						warn("Failed to create backup")
					end
				end

				-- Collect asset IDs and optionally their names
				local assetIDs = {}
				local assetNames = nil
				local instanceToKeyMap = {} -- Map instance to its unique key

				if UseInstanceNames:get() then
					-- Dedup by asset id. First instance with a given id wins the name;
					-- later instances sharing that id reuse the same upload.
					-- Different ids that happen to share a name get suffixed (_2, _3, ...)
					-- so each upload still has a distinct name.
					assetNames = {}
					local keyById = {} -- [id] = uniqueKey
					local usedNames = {} -- track final names across different ids
					local nameCounter = {}

					for i, entry in foundInstances do
						local id = entry.id
						local instance = entry.instance

						if instance then
							local uniqueKey = keyById[id]

							if not uniqueKey then
								-- First time seeing this id → new upload entry, claim the name.
								local baseName = instance.Name
								local finalName = baseName
								if usedNames[finalName] then
									nameCounter[baseName] = (nameCounter[baseName] or 1) + 1
									finalName = baseName .. "_" .. nameCounter[baseName]
									while usedNames[finalName] do
										nameCounter[baseName] = nameCounter[baseName] + 1
										finalName = baseName .. "_" .. nameCounter[baseName]
									end
								end
								usedNames[finalName] = true

								uniqueKey = id .. "#" .. i
								keyById[id] = uniqueKey
								table.insert(assetIDs, uniqueKey)
								assetNames[uniqueKey] = {
									originalId = id,
									name = finalName,
								}
							end

							-- Store mapping for later replacement
							instanceToKeyMap[instance] = uniqueKey
						end
					end
				else
					-- Default behavior: deduplicate by asset ID
					for i, entry in foundInstances do
						local id = entry.id

						if not table.find(assetIDs, id) then
							table.insert(assetIDs, id)
						end
					end
				end

				RunServer({
					assetIDs = assetIDs,
					assetNames = assetNames,
					instanceToKeyMap = instanceToKeyMap,
					CreatorID = tonumber(ID:get()),
					APIKey = API_Key:get(),
				})
			end
		end,
		Enabled = Fusion.Computed(function()
			if #FoundInstances:get() == 0 then
				return false
			end
			if not ValidIDAndAPIKey:get() then
				return
			end
			return true
		end),
		Visible = Fusion.Computed(function()
			if not NotRunning:get() then
				return false
			end
			if not RanSearch:get() then
				return
			end
			return true
		end),
	})

	local Loading = Resources.Loading:Clone()
	Loading.Parent = bg
	Fusion.Hydrate(Loading)({
		Visible = Fusion.Computed(function()
			return not NotRunning:get()
		end),
	})

	LoadingIcon = Loading.ImageLabel

	Fusion.Hydrate(Loading.Progress)({
		Text = ProgressString,
	})
end

local ToolMaid = Maid.new()

local widget

local function ToolEnabled(enabled)
	if not enabled then
		ToolMaid:Cleanup()
		return
	else
		local LoadingFrame = 1
		local LastFrame = os.clock()
		ToolMaid:Add(RunService.Heartbeat:Connect(function()
			if LoadingIcon then
				if os.clock() - LastFrame >= 0.15 then
					LoadingFrame = (LoadingFrame % 6) + 1

					LoadingIcon.ImageRectOffset = LoadingSprites[LoadingFrame].ImageRectOffset

					LastFrame = os.clock()
				end
			end
		end))
	end
end

local function CreateWidget()
	if widget then
		widget.Enabled = not widget.Enabled
		return
	end

	-- Create new "DockWidgetPluginGuiInfo" object
	local widgetInfo = DockWidgetPluginGuiInfo.new(
		Enum.InitialDockState.Float, -- Widget will be initialized in floating panel
		true, -- Widget will be initially enabled
		true, -- Don't override the previous enabled state
		351, -- Default width of the floating window
		600, -- Default height of the floating window
		351, -- Minimum width of the floating window
		600 -- Minimum height of the floating window,
	)

	-- Create new widget GUI
	widget = plugin:CreateDockWidgetPluginGui("Asset Reuploader", widgetInfo)
	widget.Title = "Asset Reuploader" -- Optional widget title
	widget.Name = "Asset Reuploader" -- Optional widget title
	widget:GetPropertyChangedSignal("Enabled"):Connect(function()
		ToolEnabled(widget.Enabled)
	end)
	CreateFusionUi(widget)
	ToolEnabled(true)
end

local function clicked()
	CreateWidget()
end

button.Click:Connect(clicked)

plugin.Unloading:Connect(function()
	ToolMaid:Cleanup()
end)
